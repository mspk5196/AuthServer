# Kubernetes Migration & Cloud-Portable DevOps Plan

> **Target Environment:** WSL2 (`7.8 GiB RAM`, `4.0 GiB Swap`) → Portable to any Linux VPS / AWS EKS  
> **Goals:** Maximum hands-on Kubernetes experience, Load Balancing (`auth-service` & `cloudstorage`), and Terraform-like portability across environments.

---

## 1. Kubernetes Choice: K3s (Stripped-Down for Max Learning)

Use **K3s**, but disable its built-in defaults so you deploy and manage real production components yourself:

```bash
# Install K3s without Traefik so you can deploy Ingress-NGINX & Gateway/Certs yourself
curl -sfL https://get.k3s.io | sh -s - --disable traefik
```

- **Why K3s?** The Kubernetes API, `kubectl`, Helm charts, CRDs, RBAC, HPA, NetworkPolicies, and Ingresses you write for K3s are **100% identical** to AWS EKS, GCP GKE, or a Linux VPS, while keeping control-plane RAM overhead around ~500–700 MB.
- **What you'll learn:** Installing `ingress-nginx` via Helm, configuring `local-path` StorageClass (which maps directly to AWS `ebs-sc` in prod), managing `CoreDNS`, `metrics-server`, and `kubelet` resource limits.

---

## 2. Making It 100% Portable (WSL2 → AWS / Any Server)

Split your setup into **two layers** so you can recreate everything on AWS or a new server in minutes:

### Layer 1: Terraform / OpenTofu (Infrastructure + Cluster Add-ons)
Use **Terraform** with separate environment directories (`envs/wsl-local` and `envs/aws-prod`):
- **Shared Terraform Module (`modules/k8s-addons`):** Uses the Terraform `helm` and `kubernetes` providers to install `ingress-nginx`, `argocd`, `atlas-operator`, `sealed-secrets`, `prometheus/grafana`, and `metrics-server` identically on **any** K8s cluster.
- **AWS-only Module (`envs/aws-prod`):** Provisions VPC, EKS cluster, Node Groups, S3 buckets, and IAM roles, then passes the EKS kubeconfig to the exact same `modules/k8s-addons` module.

### Layer 2: Kustomize or Helm + ArgoCD (Applications)
Instead of Jenkins running `docker run` with `.env` files:
1. Store all K8s manifests in a Git repo using **Kustomize** (`base/` + `overlays/wsl/` + `overlays/aws/`):
   - `base/` holds your `Deployment`, `Service`, `HPA`, `PDB`, `Ingress`.
   - `overlays/wsl/` sets `replicas: 2`, `local-path` storage, and local resource limits.
   - `overlays/aws/` sets `replicas: 3+`, `gp3` EBS storage, and production domains.
2. **ArgoCD** (running inside K8s) watches that Git repo and syncs the cluster automatically:
   - **Jenkins' new job (CI only):** Build image → Push to Docker Hub/ECR → Update image tag in the Git repo.
   - **ArgoCD's job (CD):** Detects the Git commit and performs a zero-downtime rolling update in K8s.

---

## 3. Implementing Load Balancing (`auth-service` & `cloudstorage`)

To implement real load balancing (and learn the **HLD** behind it), combine **4 Kubernetes primitives** with **2 architectural rules**:

### Kubernetes Load Balancing Stack
1. **Service (`ClusterIP`):** Distributes internal traffic across healthy Pods using `kube-proxy` (`iptables` / `IPVS`).
2. **Ingress-NGINX (L7 Load Balancer):** Handles host/path routing, TLS termination, rate limiting (`nginx.ingress.kubernetes.io/limit-rps`), and WebSockets.
3. **Horizontal Pod Autoscaler (HPA):** Automatically scales `replicas` (e.g., min `2`, max `5`) when CPU/RAM crosses a threshold (requires `metrics-server`).
4. **PodDisruptionBudget (PDB) + Probes:**
   - Add `readinessProbe` (so traffic only hits ready pods) and `livenessProbe` (auto-restarts hung backend pods).
   - Set `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`) for zero-downtime deploys from Jenkins.

### Crucial HLD Rules for Multi-Replica Services
- **For `auth-service` (Stateless Compute):** Never store sessions, OTP/MFA state, or rate-limit counters in Node.js memory. Keep all state in **`auth-redis`** so Pod 1 and Pod 2 can serve any user interchangeably.
- **For `cloudstorage-backend` (Shared Storage):** If you scale `cloudstorage-backend` to 2+ replicas using a local disk PVC (`ReadWriteOnce`), Pod 1 won't see files uploaded to Pod 2.
  - **HLD Fix:** Deploy **MinIO** (S3-compatible object storage) inside K8s on WSL2. Point `cloudstorage-backend` to MinIO via S3 SDK/env vars. When moving to AWS, swap the endpoint env var to **AWS S3** with zero code changes.

---

## 4. Database Architecture & Schema Migrations (PostgreSQL + Atlas)

### Where PostgreSQL Lives
- **Initial (WSL2 Phase):** Keep PostgreSQL running on the **Windows 11 host** to protect production data while learning K8s and save ~400–600 MB RAM inside WSL2.
- **K8s Abstraction:** Expose it inside K3s via a headless `Service` + `EndpointSlice` (e.g., `postgres-service.apps.svc.cluster.local`). When moving to **AWS**, swap only that Service to an `ExternalName` pointing to **AWS RDS** (or deploy **CloudNativePG** in-cluster)—with zero changes to app configs.
- **Schema Isolation:** `auth-server` and `adminpanel` each own their own Postgres schema (`auth` and `admin`) and their own migration history table (`atlas_schema_revisions`).

### Migration Tool Choice: **Atlas** (`ariga.io/atlas`) + **Atlas Kubernetes Operator**
- **Why Atlas (instead of Prisma Migrate or Flyway):**
  1. **ArgoCD & GitOps Native:** The **Atlas Kubernetes Operator** runs migrations via an `AtlasMigration` CRD YAML tracked in Git—ArgoCD syncs and executes it automatically without custom Jenkins `kubectl` glue.
  2. **Terraform Portability:** Follows the same declarative/versioned IaC model as Terraform (and has an official `ariga/atlas` Terraform provider).
  3. **Prevents Broken/Wrong Migrations:** Built-in **migration linting** and **drift detection** catch destructive drops or table locks in CI before they ever touch production.
  4. **Low RAM Footprint:** Lightweight Go binary (~30–50 MB RAM) compared to JVM-based tools like Flyway (~250–400 MB RAM spike), fitting your `7.8 GiB` WSL2 budget.
  5. **ORM-Agnostic:** Uses standard versioned SQL files (no reliance on Prisma Migrate), decoupling DB changes from app code.

### How Atlas Is Used (Dev → CI → Kubernetes)
1. **Dev (Laptop):** Author/generate versioned `.sql` migration files in `migrations/` using `atlas migrate diff` (or plain SQL), and commit to Git.
2. **CI Gate (Jenkins):** Spin up an ephemeral Postgres container, run `atlas migrate lint` (blocks unsafe changes) and `atlas migrate apply` to verify from scratch before building app images.
3. **Pre-Migration Backup:** Trigger `pg_dump` (or RDS snapshot in AWS) before production apply.
4. **CD Execution (Atlas Operator + ArgoCD):**
   - `AtlasMigration` runs **once** in-cluster (using a Postgres advisory lock) *before* `Deployment` pods update—never inside app container startup.
   - Use the **Expand-and-Contract** pattern (add nullable column → deploy `replicas: 2+` → backfill → drop old column in next release) for zero-downtime rollouts.

---

## 5. Release & Scheduled Deployment Strategy (CI/CD + `AdminMspkApps`)

Instead of deploying to production immediately on every branch push, separate **CI (building)** from **CD (releasing)**:

### Branching & Environment Promotion
- **Staging (`test` / `main` push):** Auto-deploys immediately to the `staging` namespace so changes can be verified right away.
- **Production (Git tag `v1.8.7` / PR to `overlays/prod/`):** Never rebuilds the image—promotes the exact tested image tag from staging.

### Scheduled Production Releases
- **ArgoCD Sync Windows (`spec.syncWindows`):** ArgoCD detects when production is `OutOfSync` and holds the release until your scheduled maintenance window (e.g., `0 2 * * *` for 2:00 AM daily). Manual sync remains available for urgent hotfixes.
- *(Alternative)* **Jenkins Scheduled / Gated Release Job:** Runs on a cron schedule or pauses at a manual `input` approval gate before updating the production GitOps tag.

### `AdminMspkApps` Integration (API-Driven Control Plane)
- Never allow `AdminMspkApps` (`G:\WEBSITE\AdminMspkApps`) to SSH or run `kubectl` / `docker` commands directly.
- Connect the `AdminMspkApps` backend to the **ArgoCD REST API** using a scoped RBAC token:
  - **Live Status (`GET /api/v1/applications`):** Display running image versions, pod health, and queued (`OutOfSync`) releases.
  - **Manual "Deploy Now" (`POST /api/v1/applications/{app}/sync`):** Trigger immediate rollout of a queued release.
  - **1-Click Rollback (`POST /api/v1/applications/{app}/rollback`):** Revert to the previous healthy revision in seconds.

> **Recommended Setup:** **Staging** auto-deploys immediately on push to `test`/`main`; **Production** uses **ArgoCD Sync Windows** (for automatic off-peak scheduled rollouts) + **ArgoCD API in `AdminMspkApps`** (for visibility, manual "Deploy Now", and 1-click rollbacks).

---

## 6. Service-to-Service Admin APIs & Auto-Discovery (`AdminMspkApps`)

Eliminate direct database coupling and manual product registration by switching to **API-first microservice communication + Kubernetes Service Discovery**:

### 1. Decouple Databases (Internal Admin APIs)
- **Rule:** Each product owns its own database privately. `AdminMspkApps` **never** connects directly to product databases.
- **Required Code Changes (New Internal APIs to Implement):**
  - **`auth-server`**: Implement `/internal/admin/*` endpoints (e.g., `/manifest`, `/stats`, `/users`, `/health`) + issue service-to-service JWTs.
  - **`cloudstorage`**: Implement `/internal/admin/*` endpoints (e.g., `/manifest`, `/stats`, `/buckets`, `/health`).
  - **`dialCare` / `doccn`**: Implement `/internal/admin/*` endpoints (e.g., `/manifest`, `/stats`, `/health`).
- **Security:**
  - Block `/internal/*` paths at `ingress-nginx` so external traffic cannot access them.
  - Enforce **Kubernetes `NetworkPolicy`** so only `AdminMspkApps` backend pods can reach `/internal/*` over internal K8s DNS (`http://<service>.apps.svc.cluster.local`).
  - Authenticate requests using a **Service-to-Service JWT** or scoped internal API key.

### 2. Automatic Product Discovery (Zero Manual Registration)
- Label every product's Kubernetes `Service` with standard discovery metadata:
  ```yaml
  metadata:
    labels:
      mspk.io/product: "true"
    annotations:
      mspk.io/name: "Cloud Storage"
      mspk.io/admin-url: "http://cloudstorage-backend.apps.svc.cluster.local:3001/internal/admin"
  ```
- Give `AdminMspkApps` a read-only Kubernetes **`ServiceAccount` (`Role` with `get/list/watch` on `services`)**.
- When any new product is deployed, `AdminMspkApps` automatically discovers its `admin-url`, fetches `GET {admin-url}/manifest` (name, version, health, admin actions/menus), and renders it dynamically in the Admin Panel UI.

---

## 7. Phased Migration Plan (Jenkins + Docker → K8s)

| Phase | What You Do | Key Concepts Learned |
| :--- | :--- | :--- |
| **1. Bootstrap** | Enable `systemd` in `/etc/wsl.conf`, install K3s (`--disable traefik`), `helm`, `k9s`. | Control plane, `kubeconfig`, CNI, CoreDNS |
| **2. Ingress & Edge** | Install `ingress-nginx` via Helm; deploy `cloudflared` as a K8s `Deployment` pointing to internal `ingress-nginx` ClusterIP. | Ingress, L7 routing, internal DNS (`svc.cluster.local`) |
| **3. State & Secrets** | Convert `.env` files to `ConfigMap` + **Sealed Secrets** (encrypted in Git). Deploy `auth-redis` & `MinIO` with PVCs; connect Windows Postgres via K8s `Service`/`EndpointSlice`. | PV/PVC, StorageClass, Secrets encryption, Service abstraction |
| **4. DB Migrations** | Install **Atlas Kubernetes Operator** via Helm; configure `AtlasMigration` CRDs for `auth` and `admin` schemas + Jenkins `atlas migrate lint`. | Declarative/versioned SQL migrations, drift detection, Expand-and-Contract |
| **5. Apps & Load Balancing** | Deploy `auth-service` & `cloudstorage` with `replicas: 2`, `readinessProbe`, `HPA`, `PDB`, and Ingress rules. | L4/L7 LB, autoscaling, zero-downtime rollouts |
| **6. GitOps CI/CD** | Install **ArgoCD**. Update Jenkinsfile to build/push image (using **Kaniko** or Docker) and commit tag bump to Git. | GitOps, CI vs CD separation, image promotion |
| **7. IaC & Hardening** | Wrap Helm add-ons in **Terraform**; add `NetworkPolicy` (zero-trust pod firewall) and resource quotas. | IaC portability, zero-trust networking |
| **8. Admin Auto-Discovery** | Implement `/internal/admin/*` + `/manifest` APIs in **`auth-server`**, **`cloudstorage`**, and **`dialCare`/`doccn`**; add `mspk.io/product=true` K8s labels and read-only `ServiceAccount` in `AdminMspkApps`. | Microservice decoupling, K8s Service Discovery, RBAC |

---

## 8. DevOps Tools & HLD Concepts to Try

### Traffic, Resilience & HLD Patterns
- **Rate Limiting & API Gateway:** Configure Ingress-NGINX rate limiting annotations, or try **Kubernetes Gateway API** (Envoy Gateway / Kong) for traffic splitting and **Canary Deployments** (e.g., send 10% of `auth-service` traffic to `v1.9.0`, 90% to `v1.8.6`).
- **Circuit Breaking & Retries:** On 16 GB+ nodes (or cloud), add **Linkerd** (lightweight service mesh) for automatic mTLS between microservices, retries, and golden metrics.
- **Zero-Trust Networking:** Write K8s **NetworkPolicies** (e.g., only `auth-service` backends can reach `auth-redis:6379`; frontends cannot talk to Redis directly).

### Observability (The 3 Pillars: Metrics, Logs, Traces)
- **Metrics:** Keep Prometheus + Grafana + Alertmanager, and add **`kube-state-metrics`** (K3s kubelet already includes cAdvisor, so you can remove the standalone `cadvisor` container).
- **Centralized Logging:** Deploy **Grafana Loki + Promtail/Alloy** (lightweight) so you can search logs across all replicas of `auth-service` in Grafana without running `kubectl logs` on each pod.
- **Distributed Tracing:** Instrument Node.js backends with **OpenTelemetry** → **Grafana Tempo / Jaeger** to trace a login request end-to-end (Frontend → Nginx Ingress → Backend → Redis).

### Security, CI/CD & Backup
- **Image Scanning:** Add **Trivy** to your Jenkins pipeline to fail builds on critical CVEs before pushing.
- **In-Cluster Builds:** Replace Docker-socket mounting in Jenkins with **Kaniko** or **BuildKit** so Jenkins builds container images securely inside K8s pods (works identically on AWS EKS where Docker daemon isn't present).
- **Disaster Recovery:** Use **Velero** to schedule automated backups of K8s manifests + PVCs to MinIO (local) or S3 (AWS).

---

## 9. RAM Budget Notes (7.8 GiB WSL2)

Running K3s + `ingress-nginx` + `argocd` + `prometheus/grafana` + `jenkins` + your apps with 2 replicas for auth/cloudstorage will use roughly **4.5–5.5 GiB RAM**:
- Set `JAVA_OPTS="-Xmx512m"` on Jenkins.
- Set `resources.requests` and `resources.limits` on every Pod so one memory leak cannot OOM-kill WSL2.
- Replace Portainer with **`k9s`** (terminal UI, 0 MB idle RAM) if memory gets tight.
- Ensure `/etc/wsl.conf` has:
  ```ini
  [boot]
  systemd=true
  ```

---

## 10. Final Tool Stack Summary

- **K3s**: Lightweight Kubernetes distribution (with `--disable traefik`) for running the cluster on WSL2 with minimal RAM overhead
- **kubectl**: CLI for inspecting, debugging, and managing Kubernetes resources
- **Helm**: Package manager for installing and configuring cluster add-ons (`ingress-nginx`, `argocd`, monitoring)
- **Kustomize**: Overlay-based manifest templating (`base/`, `overlays/wsl/`, `overlays/aws/`) for environment-specific configs without duplicating YAML
- **Terraform / OpenTofu**: Infrastructure as Code (IaC) to provision cloud infra (AWS EKS, VPC, S3) and bootstrap identical Kubernetes add-ons across any server
- **Ingress-NGINX**: L7 reverse proxy and load balancer for host/path routing, TLS termination, rate limiting, and WebSockets
- **Kubernetes Gateway API (Envoy Gateway / Kong)**: Modern Ingress replacement for traffic splitting and canary deployments
- **Cloudflared**: In-cluster Cloudflare Tunnel deployment routing external traffic directly to `ingress-nginx` without exposing host ports
- **HPA (Horizontal Pod Autoscaler)**: Automatically scales pod replicas (`auth-service`, `cloudstorage`) based on CPU/memory usage
- **metrics-server**: Collects pod/node CPU and memory metrics required by HPA and `kubectl top`
- **PDB (PodDisruptionBudget)**: Guarantees minimum healthy replicas during node drains or rolling updates
- **Redis (`auth-redis`)**: Shared distributed session, MFA/OTP, and rate-limit store so `auth-service` pods stay stateless
- **PostgreSQL (`pg_dump` / EndpointSlice / CloudNativePG)**: Primary relational database (kept on Windows 11 host initially via K8s `Service`/`EndpointSlice`, with pre-migration `pg_dump` backups; portable to AWS RDS or CloudNativePG)
- **MinIO**: Self-hosted S3-compatible object storage so `cloudstorage-backend` can scale to multiple replicas (swaps directly to AWS S3 in cloud)
- **Sealed Secrets**: Encrypts Kubernetes `Secret` manifests so `.env` credentials can be safely committed to Git
- **Jenkins**: CI pipeline runner for building, scanning, and pushing container images and updating image tags in Git
- **Kaniko / BuildKit**: Rootless in-cluster container image builder for Jenkins (removes dependency on `/var/run/docker.sock`)
- **Trivy**: Container image vulnerability scanner in Jenkins to block critical CVEs before deployment
- **ArgoCD (Sync Windows & REST API)**: GitOps continuous delivery controller that auto-syncs manifests, enforces scheduled production deployment windows, and exposes APIs for `AdminMspkApps` deploy/rollback controls
- **Atlas & Atlas Kubernetes Operator**: Cloud-native database schema migration tool and K8s operator for linting, drift detection, and GitOps-driven Postgres migrations (per schema) via `AtlasMigration` CRDs
- **Prometheus**: Scrapes and stores cluster and application metrics
- **kube-state-metrics**: Exposes Kubernetes object states (deployments, pods, HPAs) to Prometheus
- **Grafana**: Dashboards for visualizing cluster metrics, application health, logs, and traces
- **Alertmanager**: Handles Prometheus alert routing and notifications
- **Grafana Loki + Promtail / Alloy**: Lightweight centralized log aggregation across all pod replicas
- **OpenTelemetry + Grafana Tempo / Jaeger**: Distributed tracing across frontend, ingress, backend, and Redis
- **Linkerd** *(optional, for 16 GB+ nodes)*: Lightweight service mesh for automatic mTLS, retries, and circuit breaking
- **Kubernetes NetworkPolicies**: Pod-level zero-trust firewall rules restricting service-to-service communication (e.g., only `AdminMspkApps` can reach `/internal/admin/*`, only `auth-service` can reach `auth-redis`)
- **Kubernetes RBAC (`ServiceAccount` + `Role`) & Service Discovery**: Read-only K8s API access for `AdminMspkApps` to auto-discover new products labeled `mspk.io/product=true`
- **Velero**: Scheduled cluster and PVC backups to MinIO (local) or AWS S3 (cloud) for disaster recovery
- **k9s**: Terminal UI for managing and monitoring the Kubernetes cluster with zero idle RAM overhead (alternative to Portainer)

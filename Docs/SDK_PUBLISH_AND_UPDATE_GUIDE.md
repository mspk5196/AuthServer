# Publishing & Updating AuthServer SDK Packages

This guide covers how to push updates to the monorepo, sync each `sdks/*` folder to its standalone GitHub repository using `git subtree split`, and publish updated releases — either **all at once** or **one by one**.

---

## Repositories & Package Targets

| Package | Folder | GitHub Sub-Repo | Registry |
|---------|--------|-----------------|----------|
| Go SDK | `sdks/go` | `https://github.com/MSPK-APPS/auth-client-go` | GitHub Tags + `pkg.go.dev` |
| Python SDK | `sdks/python` | `https://github.com/MSPK-APPS/auth-client-python` | PyPI (`mspk-auth-client`) |
| Spring Boot Starter | `sdks/spring-boot` | `https://github.com/MSPK-APPS/auth-client-spring-boot` | Maven Central (`in.mspkapps:auth-client-spring-boot-starter`) |
| Auth Proxy Sidecar | `sdks/auth-proxy` | `https://github.com/MSPK-APPS/mspk-auth-proxy` | Docker Hub (`mspkapps/mspk-auth-proxy`) |

---

## Option A: Publish All Packages at Once (Automated Script)

Use [scripts/publish-sdks.ps1](../scripts/publish-sdks.ps1) from the repository root (`G:\MY PROJECTS\AUTH SERVER`):

```powershell
# 1. Dry run (runs tests, bumps versions, shows commands without pushing/publishing)
powershell -ExecutionPolicy Bypass -File .\scripts\publish-sdks.ps1 -Version "0.1.1" -DryRun

# 2. Publish ALL 4 packages (commits monorepo, pushes sub-repos + tags, publishes PyPI, Maven Central, Docker Hub)
$env:MAVEN_GPG_PASSPHRASE = "YOUR_GPG_PASSPHRASE"
powershell -ExecutionPolicy Bypass -File .\scripts\publish-sdks.ps1 -Version "0.1.1"

# 3. Publish only specific packages (e.g., Go + Python)
powershell -ExecutionPolicy Bypass -File .\scripts\publish-sdks.ps1 -Version "0.1.1" -Packages go,python
```

---

## Option B: Step-by-Step (One by One)

### 0. Commit & Push Monorepo (`test` branch)
Always commit your SDK edits in the monorepo first so `git subtree split` includes them:
```powershell
git add -A
git commit -m "chore(sdks): release v0.1.1"
git push origin test
```

---

### 1. Go SDK (`sdks/go` → `MSPK-APPS/auth-client-go`)
```powershell
# Run tests
pushd sdks\go; go test -v ./...; popd

# Split & push to GitHub sub-repo
git subtree split --prefix=sdks/go -b sdk-go-tmp
git push https://github.com/MSPK-APPS/auth-client-go.git sdk-go-tmp:main

# Tag the release in a temporary clone (triggers pkg.go.dev indexing)
git clone --depth 1 https://github.com/MSPK-APPS/auth-client-go.git "$env:TEMP\auth-client-go-tag"
pushd "$env:TEMP\auth-client-go-tag"
git tag v0.1.1
git push origin v0.1.1
popd
Remove-Item -Recurse -Force "$env:TEMP\auth-client-go-tag"
git branch -D sdk-go-tmp
```

---

### 2. Python SDK (`sdks/python` → `MSPK-APPS/auth-client-python` + PyPI)
1. Bump `version = "0.1.1"` in `sdks/python/pyproject.toml` (and commit to monorepo).
2. Run tests, push sub-repo, build, and upload:
```powershell
pushd sdks\python
python -m unittest discover -s tests -v
Remove-Item -Recurse -Force dist, build -ErrorAction SilentlyContinue
python -m build
twine upload dist/*
popd

git subtree split --prefix=sdks/python -b sdk-python-tmp
git push https://github.com/MSPK-APPS/auth-client-python.git sdk-python-tmp:main
git branch -D sdk-python-tmp
```

---

### 3. Spring Boot Starter (`sdks/spring-boot` → `MSPK-APPS/auth-client-spring-boot` + Maven Central)
1. Bump `<version>0.1.1</version>` in `sdks/spring-boot/pom.xml` (and commit to monorepo).
2. Push sub-repo & deploy to Maven Central (see [MAVEN_CENTRAL_PUBLISH.md](MAVEN_CENTRAL_PUBLISH.md)):
```powershell
$env:PATH = "C:\maven\apache-maven-3.9.9\bin;" + $env:PATH
$env:MAVEN_GPG_KEY = Get-Content "$env:USERPROFILE\.m2\gpg-key.asc" -Raw
$env:MAVEN_GPG_PASSPHRASE = "YOUR_GPG_PASSPHRASE"

pushd sdks\spring-boot
mvn clean deploy "-Dgpg.signer=bc"
popd

git subtree split --prefix=sdks/spring-boot -b sdk-springboot-tmp
git push https://github.com/MSPK-APPS/auth-client-spring-boot.git sdk-springboot-tmp:main
git branch -D sdk-springboot-tmp
```

---

### 4. Auth Proxy Sidecar (`sdks/auth-proxy` → `MSPK-APPS/mspk-auth-proxy` + Docker Hub)
1. Bump `"version": "0.1.1"` in `sdks/auth-proxy/package.json` (and commit to monorepo).
2. Run tests, push sub-repo, and build/push Docker image:
```powershell
node --test sdks/auth-proxy/proxy.test.js

git subtree split --prefix=sdks/auth-proxy -b sdk-proxy-tmp
git push https://github.com/MSPK-APPS/mspk-auth-proxy.git sdk-proxy-tmp:main
git branch -D sdk-proxy-tmp

docker build -t mspkapps/mspk-auth-proxy:0.1.1 -t mspkapps/mspk-auth-proxy:latest ./sdks/auth-proxy
docker push mspkapps/mspk-auth-proxy:0.1.1
docker push mspkapps/mspk-auth-proxy:latest
```

pipeline {
  agent any
  options { timestamps() }

  environment {
    APP = "auth-server"
    RUNTIME_ROOT = "/opt/runtime/auth-server"
    EMAIL = "ci@mspkapps.in"
  }

  stages {

    stage('Checkout') {
      steps {
        checkout scm
      }
    }

    stage('Set Version') {
      steps {
        script {
          def tag = sh(script: 'git describe --tags --exact-match 2>/dev/null || true', returnStdout: true).trim()
          if (!tag) {
            error('No Git tag found on this commit. Tag the commit (e.g. git tag v1.0.0 && git push origin v1.0.0) before triggering a build.')
          }
          env.IMAGE_TAG = tag
          echo "Image tag: ${tag}"
        }
      }
    }

    stage('Merge test → main') {
      steps {
        withCredentials([usernamePassword(
          credentialsId: 'github-ci-token',
          usernameVariable: 'GIT_USER',
          passwordVariable: 'GIT_TOKEN'
        )]) {
          sh '''
            set -e
            git config user.name "Jenkins CI"
            git config user.email "ci@mspkapps.in"

            git remote set-url origin https://${GIT_USER}:${GIT_TOKEN}@github.com/MSPK-APPS/auth-server.git

            git fetch origin \
              +refs/heads/main:refs/remotes/origin/main \
              +refs/heads/test:refs/remotes/origin/test

            git checkout -B main origin/main
            git merge origin/test --no-ff -m "ci: promote test → prod"
            git push origin main
          '''
        }
      }
    }

    stage('Build & Push Images') {
      steps {
        withCredentials([usernamePassword(
          credentialsId: 'dockerhub-creds',
          usernameVariable: 'DOCKER_USER',
          passwordVariable: 'DOCKER_PASS'
        )]) {
          sh '''
            bash -lc '
              set -e
              export PATH="/opt/bin:$PATH"

              echo "🔐 Loading environment variables..."
              source scripts/load-env.sh

              echo "🔐 Configuring Docker Hub auth for BuildKit..."
              mkdir -p ~/.docker
              AUTH_B64=$(printf "%s:%s" "$DOCKER_USER" "$DOCKER_PASS" | base64 -w0)
              printf "{\"auths\":{\"https://index.docker.io/v1/\":{\"auth\":\"%s\"}}}" "$AUTH_B64" > ~/.docker/config.json

              build_and_push() {
                local ctx="$1"
                local img="$2"
                shift 2
                echo "🏗️ Building & pushing ${img}..."
                buildctl build \
                  --frontend dockerfile.v0 \
                  --local context="$ctx" \
                  --local dockerfile="$ctx" \
                  "$@" \
                  --output type=image,name="docker.io/${img}",push=true
              }

              build_and_push "Cpanel/auth-server" "mspkapps/cpanel-backend:${IMAGE_TAG}"
              build_and_push "Cpanel/CpanelWeb" "mspkapps/cpanel-frontend:${IMAGE_TAG}" \
                --opt "build-arg:VITE_CPANEL_API_BASE_URL=${VITE_CPANEL_API_BASE_URL}" \
                --opt "build-arg:VITE_MAIN_PORTAL_URL=${VITE_MAIN_PORTAL_URL}"
              build_and_push "developerWeb/Backend" "mspkapps/dev-backend:${IMAGE_TAG}"
              build_and_push "developerWeb/authServerWeb" "mspkapps/dev-frontend:${IMAGE_TAG}" \
                --opt "build-arg:VITE_API_BASE_URL=${VITE_API_BASE_URL}" \
                --opt "build-arg:VITE_SUPPORT_EMAIL=${VITE_SUPPORT_EMAIL}"
              build_and_push "AccountCenter" "mspkapps/account-center-frontend:${IMAGE_TAG}" \
                --opt "build-arg:VITE_ACCOUNT_CENTER_API_BASE_URL=${VITE_ACCOUNT_CENTER_API_BASE_URL:-}"
            '
          '''
        }
      }
    }
  }

  post {
    success {
      emailext(
        to: "ci@mspkapps.in",
        subject: "✅ ${env.APP} merged test → main & pushed ${env.IMAGE_TAG} (Build #${env.BUILD_NUMBER})",
        body: """
SUCCESS ✅

Application : ${env.APP}
Build Number: ${env.BUILD_NUMBER}
Image Tag   : ${env.IMAGE_TAG}
Branch      : test → main (Images pushed to Docker Hub; ready for Argo CD sync)
""",
        attachLog: true,
        compressLog: true
      )
    }

    failure {
      emailext(
        to: "ci@mspkapps.in",
        subject: "❌ ${env.APP ?: 'auth-server'} CI FAILED (Build #${env.BUILD_NUMBER})",
        body: """
FAILURE ❌

Application : ${env.APP ?: 'auth-server'}
Build Number: ${env.BUILD_NUMBER}
Branch      : test → main

❌ Production was NOT touched.
""",
        attachLog: true,
        compressLog: true
      )
    }
  }
}

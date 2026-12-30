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
  }

  post {
    success {
      emailext(
        to: "ci@mspkapps.in",
        subject: "✅ ${env.APP} merged test → main (Build #${env.BUILD_NUMBER})",
        body: """
SUCCESS ✅

Application : ${env.APP}
Build Number: ${env.BUILD_NUMBER}
Image Tag   : ${env.IMAGE_TAG}
Branch      : test → main (No production deploy)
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

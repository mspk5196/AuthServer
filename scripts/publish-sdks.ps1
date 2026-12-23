<#
.SYNOPSIS
  Bump, test, push GitHub sub-repos, and publish updated AuthServer SDK packages.

.EXAMPLE
  .\scripts\publish-sdks.ps1 -Version "0.1.1" -DryRun
  .\scripts\publish-sdks.ps1 -Version "0.1.1"
  .\scripts\publish-sdks.ps1 -Version "0.1.1" -Packages go,python
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$')]
  [string]$Version,

  [ValidateSet('go', 'python', 'springboot', 'proxy')]
  [string[]]$Packages = @('go', 'python', 'springboot', 'proxy'),

  [string]$GoRepo = 'https://github.com/MSPK-APPS/auth-client-go.git',
  [string]$PythonRepo = 'https://github.com/MSPK-APPS/auth-client-python.git',
  [string]$SpringBootRepo = 'https://github.com/MSPK-APPS/auth-client-spring-boot.git',
  [string]$ProxyRepo = 'https://github.com/MSPK-APPS/mspk-auth-proxy.git',
  [string]$DockerImage = 'mspkapps/mspk-auth-proxy',

  [switch]$SkipMonorepoPush,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $RepoRoot

function Run-Step([string]$Label, [scriptblock]$Action) {
  Write-Host "`n==> $Label" -ForegroundColor Cyan
  if ($DryRun) {
    Write-Host "    [DRY RUN] Skipped execution" -ForegroundColor Yellow
    return
  }
  & $Action
  if ($LASTEXITCODE -ne 0) {
    throw "Step failed with exit code $LASTEXITCODE : $Label"
  }
}

function Push-Subtree([string]$Prefix, [string]$RemoteUrl, [string]$TagName) {
  $tmpBranch = "sdk-split-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
  try {
    git subtree split --prefix=$Prefix -b $tmpBranch
    if ($LASTEXITCODE -ne 0) { throw "git subtree split failed for $Prefix" }

    git push $RemoteUrl "${tmpBranch}:main"
    if ($LASTEXITCODE -ne 0) { throw "git push to $RemoteUrl failed" }

    if ($TagName) {
      $tagClone = Join-Path $env:TEMP "tag-$tmpBranch"
      if (Test-Path $tagClone) { Remove-Item -Recurse -Force $tagClone }
      git clone --depth 1 $RemoteUrl $tagClone
      Push-Location $tagClone
      try {
        git tag $TagName
        git push origin $TagName
      } finally {
        Pop-Location
        Remove-Item -Recurse -Force $tagClone -ErrorAction SilentlyContinue
      }
    }
  } finally {
    git branch -D $tmpBranch 2>$null | Out-Null
  }
}

# 1. Bump versions in manifests
if ($Packages -contains 'python') {
  $pyproject = Join-Path $RepoRoot 'sdks\python\pyproject.toml'
  $content = Get-Content $pyproject -Raw
  $updated = $content -replace '(?m)^version\s*=\s*"[^"]+"', "version = `"$Version`""
  if (-not $DryRun) { Set-Content -Path $pyproject -Value $updated -NoNewline }
  Write-Host "Bumped sdks/python/pyproject.toml -> $Version"
}

if ($Packages -contains 'springboot') {
  $pom = Join-Path $RepoRoot 'sdks\spring-boot\pom.xml'
  $content = Get-Content $pom -Raw
  $updated = [regex]::Replace($content, '(<artifactId>auth-client-spring-boot-starter</artifactId>\s*<version>)[^<]+(</version>)', "`${1}$Version`${2}")
  if (-not $DryRun) { Set-Content -Path $pom -Value $updated -NoNewline }
  Write-Host "Bumped sdks/spring-boot/pom.xml -> $Version"
}

if ($Packages -contains 'proxy') {
  $pkgJson = Join-Path $RepoRoot 'sdks\auth-proxy\package.json'
  $content = Get-Content $pkgJson -Raw
  $updated = $content -replace '"version"\s*:\s*"[^"]+"', "`"version`": `"$Version`""
  if (-not $DryRun) { Set-Content -Path $pkgJson -Value $updated -NoNewline }
  Write-Host "Bumped sdks/auth-proxy/package.json -> $Version"
}

# 2. Run unit tests before committing/publishing
if ($Packages -contains 'go') {
  Run-Step 'Testing Go SDK' {
    Push-Location 'sdks\go'
    try { go test -v ./... } finally { Pop-Location }
  }
}

if ($Packages -contains 'python') {
  Run-Step 'Testing Python SDK' {
    Push-Location 'sdks\python'
    try { python -m unittest discover -s tests -v } finally { Pop-Location }
  }
}

if ($Packages -contains 'proxy') {
  Run-Step 'Testing Auth Proxy Sidecar' {
    node --test 'sdks/auth-proxy/proxy.test.js'
  }
}

# 3. Commit & push monorepo
if (-not $SkipMonorepoPush) {
  Run-Step "Committing & pushing monorepo changes for v$Version" {
    git add sdks/
    $pending = git status --porcelain sdks/
    if ($pending) {
      git commit -m "chore(sdks): release v$Version"
    }
    git push origin HEAD
  }
}

# 4. Push sub-repos & publish packages
$tag = "v$Version"

if ($Packages -contains 'go') {
  Run-Step "Publishing Go SDK ($tag) to $GoRepo" {
    Push-Subtree -Prefix 'sdks/go' -RemoteUrl $GoRepo -TagName $tag
  }
}

if ($Packages -contains 'python') {
  Run-Step "Publishing Python SDK ($Version) to $PythonRepo and PyPI" {
    Push-Subtree -Prefix 'sdks/python' -RemoteUrl $PythonRepo -TagName $tag
    Push-Location 'sdks\python'
    try {
      if (Test-Path 'dist') { Remove-Item -Recurse -Force 'dist' }
      if (Test-Path 'build') { Remove-Item -Recurse -Force 'build' }
      python -m build
      twine upload dist/*
    } finally {
      Pop-Location
    }
  }
}

if ($Packages -contains 'springboot') {
  Run-Step "Publishing Spring Boot Starter ($Version) to $SpringBootRepo and Maven Central" {
    Push-Subtree -Prefix 'sdks/spring-boot' -RemoteUrl $SpringBootRepo -TagName $tag
    if (Test-Path 'C:\maven\apache-maven-3.9.9\bin') {
      $env:PATH = "C:\maven\apache-maven-3.9.9\bin;" + $env:PATH
    }
    $gpgKeyPath = Join-Path $env:USERPROFILE '.m2\gpg-key.asc'
    if ((-not $env:MAVEN_GPG_KEY) -and (Test-Path $gpgKeyPath)) {
      $env:MAVEN_GPG_KEY = Get-Content $gpgKeyPath -Raw
    }
    Push-Location 'sdks\spring-boot'
    try {
      mvn clean deploy "-Dgpg.signer=bc"
    } finally {
      Pop-Location
    }
  }
}

if ($Packages -contains 'proxy') {
  Run-Step "Publishing Auth Proxy ($Version) to $ProxyRepo and Docker Hub" {
    Push-Subtree -Prefix 'sdks/auth-proxy' -RemoteUrl $ProxyRepo -TagName $tag
    docker build -t "${DockerImage}:${Version}" -t "${DockerImage}:latest" ./sdks/auth-proxy
    docker push "${DockerImage}:${Version}"
    docker push "${DockerImage}:latest"
  }
}

Write-Host "`nAll selected SDKs processed for v$Version." -ForegroundColor Green

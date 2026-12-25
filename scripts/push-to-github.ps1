$ErrorActionPreference = "Stop"
$env:VERSION = "v1.6.10"

# 1. Stage and commit the group sync changes on development
git add .
git commit -m "Fixed UI rendering of group apps with unified account center"

# 2. Push development to BOTH origin (MSPK-APPS) and origin-aws (mspk5196)
git push origin development
git push origin-aws development

# 3. Merge into test and push to origin
git checkout test
git merge development
git tag $env:VERSION
git push origin test $env:VERSION
git checkout development

$ErrorActionPreference = "Stop"
$env:VERSION = "v1.6.7"

# 1. Stage and commit the group sync changes on development
git add .
git commit -m "Updated the unified password email so it clearly explains that the password applies across the entire group and lists all affected apps"

# 2. Push development to BOTH origin (MSPK-APPS) and origin-aws (mspk5196)
git push origin development
git push origin-aws development

# 3. Merge into test and push to origin
git checkout test
git merge development
git tag $env:VERSION
git push origin test $env:VERSION

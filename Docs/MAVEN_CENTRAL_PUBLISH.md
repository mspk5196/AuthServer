# Publishing `auth-client-spring-boot-starter` to Maven Central (Windows Guide)

This guide documents the complete, verified workflow for publishing `in.mspkapps:auth-client-spring-boot-starter` from `sdks/spring-boot` to Maven Central (`central.sonatype.com`) on Windows.

---

## 1. One-Time Sonatype Central Portal Setup

1. Sign in at `https://central.sonatype.com` and verify your namespace (`in.mspkapps`) using the DNS `TXT` record on `mspkapps.in`.
2. Go to **Account → Generate User Token** and copy the generated username and password.
3. Create `C:\Users\<YOUR_USER>\.m2\settings.xml` (Maven does not create this file automatically):
   ```xml
   <settings>
     <servers>
       <server>
         <id>central</id>
         <username>YOUR_CENTRAL_TOKEN_USERNAME</username>
         <password>YOUR_CENTRAL_TOKEN_PASSWORD</password>
       </server>
     </servers>
   </settings>
   ```

---

## 2. One-Time Maven & GPG Setup on Windows

### Install Apache Maven
`dlcdn.apache.org` removes older patch versions, so use `archive.apache.org`:
```powershell
Invoke-WebRequest -Uri "https://archive.apache.org/dist/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip" -OutFile "$env:TEMP\maven.zip"
Expand-Archive "$env:TEMP\maven.zip" -DestinationPath "C:\maven" -Force
$env:PATH = "C:\maven\apache-maven-3.9.9\bin;C:\Program Files\Git\usr\bin;" + $env:PATH
mvn -v
```
*(Optional: add `C:\maven\apache-maven-3.9.9\bin` to your Windows User `Path` environment variable to keep `mvn` available in new terminals.)*

### Generate, Upload & Export GPG Key
Git for Windows includes `gpg.exe` at `C:\Program Files\Git\usr\bin\gpg.exe`:
```powershell
gpg --gen-key
gpg --list-keys --keyid-format=long
```
Copy your 16-character hex `<KEY_ID>` from the `pub` line, upload it to a public keyserver, and export the armored private key:
```powershell
gpg --keyserver keyserver.ubuntu.com --send-keys <YOUR_16_CHAR_KEY_ID>
gpg --armor --export-secret-keys > ~/.m2/gpg-key.asc
```

---

## 3. `pom.xml` Configuration (`sdks/spring-boot/pom.xml`)

`sdks/spring-boot/pom.xml` is already configured with:
- Required Central metadata: `<name>`, `<description>`, `<url>`, `<licenses>` (MIT), `<developers>`, and `<scm>` (`https://github.com/MSPK-APPS/auth-client-spring-boot`).
- `maven-source-plugin` (`jar-no-fork`) and `maven-javadoc-plugin` (`doclint=none`).
- `maven-gpg-plugin` (`3.2.7`) for artifact signing.
- `org.sonatype.central:central-publishing-maven-plugin` (`0.6.0`) with `<publishingServerId>central</publishingServerId>` and `<autoPublish>true</autoPublish>`.

---

## 4. Build, Sign & Publish

> **Note:** On Windows, Git's MSYS2 `gpg.exe` can fail when invoked directly by `maven-gpg-plugin` (`Could not determine gpg version`). Use the built-in pure-Java BouncyCastle signer (`-Dgpg.signer=bc`) instead.

Run these commands **in order** (press Enter after each):

```powershell
cd "G:\MY PROJECTS\AUTH SERVER\sdks\spring-boot"
$env:PATH = "C:\maven\apache-maven-3.9.9\bin;" + $env:PATH
$env:MAVEN_GPG_KEY = Get-Content "$env:USERPROFILE\.m2\gpg-key.asc" -Raw
$env:MAVEN_GPG_PASSPHRASE = "YOUR_GPG_PASSPHRASE"
mvn clean deploy "-Dgpg.signer=bc"
```

---

## 5. Releasing Future Versions

1. Bump `<version>` in `sdks/spring-boot/pom.xml` (e.g. `0.1.0` → `0.1.1`).
2. Re-run the Section 4 commands (`mvn clean deploy "-Dgpg.signer=bc"`).
3. Sync the `sdks/spring-boot` subtree to `MSPK-APPS/auth-client-spring-boot` if needed:
   ```bash
   git subtree split --prefix=sdks/spring-boot -b sdk-springboot
   git push https://github.com/MSPK-APPS/auth-client-spring-boot.git sdk-springboot:main
   ```

# IllyriCom · Menaxhimi i pushimeve

Portal administratori dhe portal punëtori me databazë SQLite, hyrje me fjalëkalim, kërkesa pushimi, kalendar dhe regjistër auditimi. Punëtorët shohin vetëm llogarinë e vet; katër administratorët shohin inboxin dhe historikun e ekipit.

## Nisja në VS Code

1. Hape folderin `IllyriCom-Pushimet` në VS Code.
2. Hape **Terminal → New Terminal**.
3. Instalo paketën për ruajtjen e dokumenteve dhe nise serverin:

   ```powershell
   python -m pip install -r requirements.txt
   python server.py
   ```

4. Hape `http://127.0.0.1:8000` në shfletues.
5. Herën e parë hapet konfigurimi fillestar. Vendos fjalëkalim të veçantë për secilin nga 4 adminët. Punëtorët marrin username-in sipas emrit dhe fjalëkalimin fillestar sipas radhës.

Në Windows, serverin mund ta nisësh edhe duke hapur `start.bat`.

Kërkohet Python 3.10 ose më i ri. Në Windows, `start.bat` e instalon paketën nëse nevojitet dhe pastaj e nis serverin. Mbaje dritaren e terminalit hapur sa kohë që serveri është në punë; ndaloje me **Ctrl+C**.

### Username-et fillestare

Adminët: `arditi`, `orgesa`, `altrim`, `hajdin`; fjalëkalimet caktohen gjatë konfigurimit të parë.

Punëtorët kyçen me emrin si username: `Dorian` / `illyricome1`, `Triumf` / `illyricome2`, `Dion` / `illyricome3`, `Adhurim` / `illyricome4`, `Fion` / `illyricome5`, `Rinor` / `illyricome6`, `Orgesa` / `illyricome7`, `Rinesa` / `illyricome8`, `Hamdi` / `illyricome9`, `Ernis` / `illyricome10`. Meqë Orgesa është edhe admin, username-i i punëtores është `orgesa-e07`. Fjalëkalimi fillestar duhet ndërruar në hyrjen e parë. Adminët mund të krijojnë punëtorë shtesë te **Ekipi**; për ta caktohen fjalëkalimet `illyricome11` e tutje dhe po ashtu duhet ndërruar në hyrjen e parë. Nga **Ekipi**, adminët mund t’ua çaktivizojnë llogaritë punëtorëve ose t’i rikthejnë. Çaktivizimi heq hyrjen dhe ruan pushimet e auditimin.

## Ndarja e roleve dhe të dhënat

Serveri kontrollon rolin në çdo API-kërkesë. Punëtori nuk mund të hyjë në portalin e adminit, të lexojë kërkesat e kolegëve ose të ndryshojë statuset. Hyrja bëhet me llogari dhe fjalëkalim; portali nuk ka ndërrim profilesh.

Kërkesat e reja dalin në inboxin e adminëve. Miratimi ose refuzimi shkruhet në **Aktivitet** me adminin, kohën, llojin e veprimit, punëtorin dhe shënimin. Adminët i shohin ndryshimet e njëri-tjetrit pas rifreskimit automatik (çdo 4 sekonda). Vetëm pushimet e miratuara dalin në kalendar; aty shfaqet edhe inicialja e adminit vendimmarrës dhe një hover me hollësi.

Punëtori mund t’i bashkëngjisë kërkesës një dokument PDF, JPG/JPEG ose PNG deri në 10 MB në serverin lokal dhe 4 MB në Vercel. Në Vercel dokumentet enkriptohen në aplikacion dhe ruhen në Blob privat; nuk shërbehen me lidhje publike. Punëtori mund t’i shohë dokumentet e veta, ndërsa adminët dokumentet e ekipit. Nëse ngarkimi dështon pasi kërkesa është krijuar, te **Pushimet e mia** shfaqet mundësia për ta provuar sërish. Në përdorim lokal çelësi ruhet te `data/.attachment.key`; në Vercel ruhet si `ILLYRICOM_ATTACHMENT_KEY`. Ruaje çelësin rezervë në vend të sigurt, sepse pa të dokumentet nuk lexohen.

### Hostimi falas në Azure App Service

Azure mund ta japë aplikacionin në një adresë falas `https://<emri>.azurewebsites.net`. Krijo një Web App Linux me Python 3.14, planin **Free F1**, dhe cakto komandën e nisjes `python server.py`. Te **Configuration → Application settings**, cakto:

- `ILLYRICOM_HOST=0.0.0.0`
- `ILLYRICOM_PORT=8000`
- `ILLYRICOM_DATA_DIR=/home/illyricom-data` — databaza SQLite, dokumentet e enkriptuara dhe çelësi rezervë ruhen në hapësirën e qëndrueshme të App Service.
- `ILLYRICOM_SECURE_COOKIE=1`
- `ILLYRICOM_PUBLIC_ORIGIN=https://<emri>.azurewebsites.net`
- `ILLYRICOM_GRAPH_TENANT_ID`, `ILLYRICOM_GRAPH_CLIENT_ID`, `ILLYRICOM_GRAPH_CLIENT_SECRET`, `ILLYRICOM_TEAMS_ADMIN_EMAILS` — për sinkronizimin e kalendarëve të katër adminëve.

Aktivizo **Always On** vetëm nëse plani e lejon; F1 mund ta ndalë aplikacionin kur tejkalohen kuotat dhe Microsoft e përcakton këtë plan për zhvillim e testim, pa SLA. Ky konfigurim është për pilot falas; për përdorim të rregullt duhet plan që mbulon ngarkesën dhe ruajtjen rezervë.

Nëse GitHub lidhet te **Deployment Center**, zgjidh repository `doooriiaan/IllyriCom-Pushimet` dhe degën `main`; sigurohu që folderi i projektit të jetë rrënja e deployment-it. Aplikacioni nis pa kërkesa dhe konfigurimi i parë bëhet te `/setup.html`.

### Hostimi në Vercel

`server.py` ofron ASGI `app` për Vercel. Vercel nuk përdor SQLite-në lokale: shto një databazë PostgreSQL dhe lidhe me projektin përmes `DATABASE_URL`. Krijo edhe një Vercel Blob store me qasje **Private**. Vercel e lidh me `BLOB_STORE_ID` dhe OIDC; kodi nuk ruan fjalëkalim Blob në Git. Projekti cakton funksionet në Frankfurt (`fra1`); zgjidh Frankfurt edhe për databazën dhe Blob.

Shto këto variabla në **Project → Settings → Environment Variables**:

- `DATABASE_URL` — lidhja PostgreSQL nga Neon ose ofruesi tjetër.
- `ILLYRICOM_ATTACHMENT_KEY` — çelës Fernet i krijuar me `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`.
- `ILLYRICOM_SETUP_TOKEN` — token i rastësishëm njëpërdorimësh, krijoje me `python -c "import secrets; print(secrets.token_urlsafe(32))"`.
- `ILLYRICOM_GRAPH_TENANT_ID`, `ILLYRICOM_GRAPH_CLIENT_ID`, `ILLYRICOM_GRAPH_CLIENT_SECRET` — kredencialet e aplikacionit Microsoft Entra për sinkronizimin Teams.
- `ILLYRICOM_TEAMS_ADMIN_EMAILS` — katër email-at e mailbox-ave të adminëve, të ndarë me presje.
- `ILLYRICOM_TEAMS_TIME_ZONE` — opsionale; parazgjedhja është `Central European Standard Time`.

Pasi databaza dhe Blob të jenë lidhur dhe variablat të jenë vendosur, hap `/setup.html`, vendos tokenin dhe cakto fjalëkalimet e katër adminëve. Punëtorët marrin kredencialet fillestare që shfaq sistemi dhe duhet t’i ndërrojnë në hyrjen e parë. Pas konfigurimit fillestar, hiqe `ILLYRICOM_SETUP_TOKEN` nga mjedisi. Databaza e re nuk përmban të dhënat lokale; llogaritë krijohen në konfigurimin e parë.

Vercel Functions kufizon trupin e kërkesës në 4.5 MB, prandaj dokumenti në Vercel kufizohet në 4 MB që të përfshihet edhe multipart-i. Për përdorim të kompanisë, plani Hobby i Vercel-it nuk lejohet për përdorim komercial sipas [kushteve të Vercel-it](https://vercel.com/legal/terms); për prodhim duhet plan që lejon përdorim biznesi.

### Sinkronizimi me Teams

Vetëm kur admini e miraton pushimin, serveri krijon ngjarje gjithëditore në kalendarët Exchange të katër adminëve Arditi, Orgesa, Altrim dhe Hajdin, të cilët shfaqen në Teams. Ngjarjet nuk dërgohen në kalendarët e punëtorëve. Kërkesat në pritje dhe ato të refuzuara nuk dërgohen; edhe **Riprovo** punon vetëm për pushime të miratuara. Titulli përmban vetëm emrin e punëtorit dhe “Pushim”; dokumenti mjekësor, lloji i pushimit dhe shënimet nuk dërgohen në Teams.

Për ta aktivizuar, administratori i Microsoft 365 duhet të regjistrojë aplikacionin në Microsoft Entra dhe në Exchange Online t’i caktojë aplikacionit lejen **Application `Calendars.ReadWrite`** të kufizuar me **RBAC for Applications** te katër mailbox-at e adminëve. Nëse përdoret RBAC for Applications, mos i jep aplikacionit edhe lejen `Calendars.ReadWrite` pa kufizim në Entra: lejet e pakufizuara dhe ato me scope bashkohen dhe mund ta zgjerojnë qasjen te mailbox-at e tjerë. Pastaj vendosen vlerat e mësipërme te **Vercel → Project → Settings → Environment Variables**. Mos e ruaj sekretin në kod ose në Git. Pa këto konfigurime, kërkesa miratohet normalisht, por ngjarja nuk dërgohet në Teams.

Në përdorim lokal databaza ruhet te `data/illyricom.sqlite3`; në Vercel përdoret PostgreSQL e lidhur me projektin. Fjalëkalimet ruhen si hash, jo tekst i lexueshëm. Konfigurimi fillestar mund të kryhet vetëm një herë. Bëj kopje rezervë të databazës dhe të `ILLYRICOM_ATTACHMENT_KEY` për të ruajtur historikun dhe dokumentet.

Sistemi nis pa kërkesa, historik ose veprime të sajuara. Konfigurimi fillestar shton vetëm katër adminët dhe dhjetë punëtorët e dhënë.

Serveri dëgjon në rrjetin lokal në portin 8000. Për ta hapur nga kompjuterë të tjerë në të njëjtin rrjet, përdor adresën IP të kompjuterit ku po punon serveri, p.sh. `http://192.168.1.25:8000`, dhe lejo portin në Windows Firewall për rrjet privat. HTTP nuk i enkripton fjalëkalimet gjatë kalimit në rrjet, prandaj përdore vetëm për pilot në rrjet të besuar. Për përdorim të rregullt ose nga interneti vendose pas HTTPS; konfiguro `ILLYRICOM_SECURE_COOKIE=1` dhe `ILLYRICOM_PUBLIC_ORIGIN=https://adresa-jote`.

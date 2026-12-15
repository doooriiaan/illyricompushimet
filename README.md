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

Punëtori mund t’i bashkëngjisë kërkesës një dokument PDF, JPG/JPEG ose PNG deri në 10 MB. Dokumentet enkriptohen në server dhe nuk shërbehen si skedarë publikë; punëtori mund t’i shohë dokumentet e veta, ndërsa adminët dokumentet e ekipit. Nëse ngarkimi dështon pasi kërkesa është krijuar, te **Pushimet e mia** shfaqet mundësia për ta provuar sërish. Çelësi i enkriptimit ruhet te `data/.attachment.key`; mbaje të përfshirë në kopjen rezervë të mbrojtur të folderit `data`, sepse pa të dokumentet e ruajtura nuk lexohen.

### Sinkronizimi me Teams

Kur admini miraton pushimin, serveri mund ta krijojë menjëherë si ngjarje gjithëditore në kalendarët Exchange të katër adminëve, të cilët shfaqen në kalendarin e Teams. Titulli ka vetëm emrin e punëtorit dhe fjalën “Pushim”; nuk dërgohet dokumenti mjekësor ose lloji i pushimit në Teams. Nëse një kalendar nuk sinkronizohet, te kërkesa shfaqet butoni **Riprovo**.

Për ta aktivizuar, administratori i Microsoft 365 duhet të regjistrojë aplikacion në Microsoft Entra, t’i japë Graph lejen **Application `Calendars.ReadWrite`** me pëlqim administratori dhe ta kufizojë qasjen te katër mailbox-at e adminëve në Exchange. Pastaj caktohen këto variabla të mjedisit te kompjuteri/serveri ku niset aplikacioni: `ILLYRICOM_GRAPH_TENANT_ID`, `ILLYRICOM_GRAPH_CLIENT_ID`, `ILLYRICOM_GRAPH_CLIENT_SECRET`, `ILLYRICOM_TEAMS_ADMIN_EMAILS` (katër email-a të ndarë me presje). Mos e ruaj sekretin në kod ose në Git. Opsionale: `ILLYRICOM_TEAMS_TIME_ZONE` (parazgjedhja `Central European Standard Time`). Pa këto konfigurime, kërkesa miratohet normalisht, por ngjarja nuk dërgohet në Teams.

Databaza ruhet te `data/illyricom.sqlite3`; fjalëkalimet ruhen si hash, jo tekst i lexueshëm. Konfigurimi fillestar mund të kryhet vetëm një herë. Bëj kopje rezervë të folderit `data` për të ruajtur historikun.

Sistemi nis pa kërkesa, historik ose veprime të sajuara. Konfigurimi fillestar shton vetëm katër adminët dhe dhjetë punëtorët e dhënë.

Serveri dëgjon në rrjetin lokal në portin 8000. Për ta hapur nga kompjuterë të tjerë në të njëjtin rrjet, përdor adresën IP të kompjuterit ku po punon serveri, p.sh. `http://192.168.1.25:8000`, dhe lejo portin në Windows Firewall për rrjet privat. HTTP nuk i enkripton fjalëkalimet gjatë kalimit në rrjet, prandaj përdore vetëm për pilot në rrjet të besuar. Për përdorim të rregullt ose nga interneti vendose pas HTTPS; konfiguro `ILLYRICOM_SECURE_COOKIE=1` dhe `ILLYRICOM_PUBLIC_ORIGIN=https://adresa-jote`.

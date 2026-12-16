# ILLYRICOM · Menaxhimi i pushimeve

Sistem me portal të veçantë për punëtorët dhe portal të veçantë për katër administratorët. Punëtori sheh vetëm kërkesat dhe dokumentet e veta; adminët menaxhojnë kërkesat e ekipit, kalendarin, llogaritë dhe historikun.

## Nisja në kompjuter

1. Hape folderin `IllyriCom-Pushimet` në VS Code.
2. Hape **Terminal → New Terminal** dhe nise serverin:

   ```powershell
   python -m pip install -r requirements.txt
   python server.py
   ```

3. Hape `http://127.0.0.1:8000`. Në konfigurimin e parë cakto fjalëkalimet e katër adminëve.

Në Windows mund ta nisësh edhe me `start.bat`. Serveri lokal ruan databazën te `data/illyricom.sqlite3` dhe çelësin e dokumenteve te `data/.attachment.key`.

## Llogaritë fillestare

Adminët: `arditi`, `orgesa`, `altrim`, `hajdin`. Secili admin zgjedh fjalëkalimin gjatë konfigurimit fillestar dhe e ndërron në hyrjen e parë.

Punëtorët: Dorian Krasniqi (`dorian`), Triumf Kurti (`triumf`), Dion Bogaj (`dion`), Adhurim Gashi (`adhurim`), Fion Islami (`fion`), Rinor Halili (`rinor`), Orgesa Berisha (`orgesa-e07`), Rinesa Ibishi (`rinesa`), Hamdi Rexha (`hamdi`), Ernis Kasumi (`ernis`), Hajdin Veliqi (`hajdin-e11`), Altrim Havolli (`altrim-e12`) dhe Ardit Kuci (`ardit-kuci`). Fjalëkalimet fillestare përdorin prefiksin privat të Netlify të ndjekur nga numri i llogarisë; secili duhet ta ndërrojë në hyrjen e parë. Emrat e hyrjes për Orgesa, Hajdin dhe Altrim ndryshojnë nga username-i i tyre administrativ, që secili rol të ketë llogari të veçantë.

Adminët mund të shtojnë dhe çaktivizojnë llogari punëtorësh te **Ekipi**. Çaktivizimi ua ndal hyrjen dhe e ruan historikun. Sistemi nuk krijon kërkesa ose veprime prove.

## Si punon sistemi

- Kërkesat e reja shfaqen në inboxin e adminëve. Adminët mund t’i miratojnë ose refuzojnë; vendimi ruan emrin e adminit, kohën dhe komentin në aktivitet.
- Punëtori e menaxhon vetëm llogarinë e vet. Serveri kontrollon rolin në çdo kërkesë API.
- Kalendarët dhe historiku shfaqin kërkesat e miratuara dhe ruhen për vite. Datat shfaqen me emrat anglisht të muajve.
- Punëtori mund të bashkëngjisë PDF, JPG/JPEG ose PNG deri në 10 MB lokalisht dhe 4 MB në Netlify. Dokumentet e hostuara enkriptohen në aplikacion dhe ruhen në Netlify Blobs; qasja bëhet vetëm përmes sistemit pas kontrollit të rolit.
- Katër adminët e shohin regjistrin e veprimeve. Portali rifreskohet periodikisht për ndryshimet e reja.

## Hostimi në Netlify

Projekti përmban `netlify.toml` dhe një backend JavaScript/Node për Netlify Functions. Kur projekti importohet nga GitHub, Netlify merr `npm run build` si komandën e build-it, përgatit faqet publike, krijon databazën PostgreSQL nga migrimi dhe lidh ruajtjen e dokumenteve me Netlify Blobs.

1. Në Netlify zgjidh **Add new project → Import an existing project** dhe lidh repository `doooriiaan/IllyriCom-Pushimet`, dega `main`.
2. Te **Project configuration → Environment variables** shto:

   - `ILLYRICOM_SETUP_TOKEN` — token i rastësishëm për konfigurimin e parë. Gjeneroje në terminal me:

     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
     ```

   - `ILLYRICOM_WORKER_PASSWORD_PREFIX` — prefiksi privat për fjalëkalimet fillestare të punëtorëve; sistemi shton numrin e llogarisë. Secili punëtor duhet ta ndryshojë fjalëkalimin në hyrjen e parë.

   - `ILLYRICOM_ATTACHMENT_KEY` — çelës 32-byte (64 shifra hex) për enkriptimin e dokumenteve. Gjeneroje me:

     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
     ```

3. Pas deploy-it, hape `/setup.html`, vendose tokenin dhe cakto fjalëkalimet e katër adminëve. Pastaj hiqe `ILLYRICOM_SETUP_TOKEN` nga variablat e projektit. Llogaritë e punëtorëve përfshihen në konfigurimin e parë.
4. Ruaji tokenin e çelësin e dokumenteve në një vend të sigurt. Mos i vendos në Git. Pa çelësin e dokumenteve, skedarët e ngarkuar më herët nuk mund të lexohen.

Plani Free i Netlify përfshin 300 kredite mujore me kufi të fortë dhe pa tarifim automatik; nëse harxhohen kreditet, projekti mund të ndalet deri në ciklin pasues. Shiko [kufijtë dhe përdorimin e krediteve](https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/credit-based-pricing-plans/) para përdorimit të rregullt. Netlify ofron databazë PostgreSQL të menaxhuar dhe ruajtjen e dokumenteve përmes Blobs; përdorimi i databazës llogaritet sipas compute-it dhe trafikut.

## Sinkronizimi me kalendarët e Teams

Kur admini e miraton kërkesën, aplikacioni mund ta shtojë pushimin si ngjarje gjithëditore në kalendarët Exchange të katër adminëve; punëtorët, kërkesat në pritje dhe ato të refuzuara nuk sinkronizohen. Për këtë nevojitet miratimi nga administratori i Microsoft 365, aplikacioni në Microsoft Entra dhe leja `Calendars.ReadWrite` e kufizuar në katër mailbox-at e adminëve me Exchange RBAC for Applications.

Për sinkronizim vendosi këto variabla sekrete në Netlify:

- `ILLYRICOM_GRAPH_TENANT_ID`
- `ILLYRICOM_GRAPH_CLIENT_ID`
- `ILLYRICOM_GRAPH_CLIENT_SECRET`
- `ILLYRICOM_TEAMS_ADMIN_EMAILS` — katër email-at e adminëve, të ndarë me presje
- `ILLYRICOM_TEAMS_TIME_ZONE` — opsionale; parazgjedhja `Central European Standard Time`

Titulli i ngjarjes përmban vetëm emrin e punëtorit dhe “Pushim”. Shënimet dhe dokumentet nuk dërgohen në Teams. Pa miratimin dhe kredencialet e Microsoft 365, aplikacioni vazhdon të punojë dhe miratimet ruhen vetëm në sistem.

## Ruajtja e të dhënave

Netlify mban të dhënat e përdoruesve, kërkesave, vendimeve, aktiviteteve dhe lidhjeve të kalendarit në PostgreSQL. Dokumentet ruhen veçmas në Blob privat dhe enkriptohen para ngarkimit. Bëj kopje rezervë të databazës dhe ruaje çelësin `ILLYRICOM_ATTACHMENT_KEY` jashtë GitHub.

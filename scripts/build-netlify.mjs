import { cp, mkdir, rm } from "node:fs/promises";

const files = ["index.html", "admin.html", "worker.html", "setup.html", "change-password.html", "app.js", "i18n.js", "styles.css", "illyricom-logo.png"];
await rm("public", { recursive: true, force: true });
await mkdir("public", { recursive: true });
for (const file of files) await cp(file, `public/${file}`);
console.log(`Prepared ${files.length} IllyriCom pages and assets for Netlify.`);

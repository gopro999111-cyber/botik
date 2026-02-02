import { chromium } from "playwright";
import fs from "fs";
import fetch from "node-fetch";
import crypto from "crypto";
import { login } from "./login.js";

const WEBHOOK_URL = "https://discord.com/api/webhooks/1462854392570183702/fNoEyNK3qJ8XqEovBjL76rTn3WZoIU_Rpv5b5j5aVRLXACg3wB1PqMLjyg4P7E5R7MVd";
const CHECK_INTERVAL = 30_000; // 30 сек
const NOTIFIED_FILE = "./notified_ids.json";

if (!fs.existsSync(NOTIFIED_FILE)) {
  fs.writeFileSync(NOTIFIED_FILE, JSON.stringify([]));
}

const notifiedIds = new Set(JSON.parse(fs.readFileSync(NOTIFIED_FILE, "utf8")));

// Railway/Node can terminate the process on unhandled promise rejections.
process.on("unhandledRejection", (err) => {
  console.error("❌ UNHANDLED REJECTION:", err);
});

process.on("uncaughtException", (err) => {
  console.error("❌ UNCAUGHT EXCEPTION:", err);
});

function stableId(rawId, text) {
  const id = (rawId ?? "").toString().trim();
  if (id) return id;
  return crypto.createHash("sha1").update(String(text ?? "")).digest("hex");
}

function clampForDiscord(text, max = 1800) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max) + "\n…(обрезано)";
}

async function postToWebhook(content) {
  const res = await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content })
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Webhook failed: ${res.status} ${res.statusText} ${body}`);
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"]
  });

  const context = await browser.newContext();
  const page = await context.newPage();

  await login(page);

  console.log("✅ Бот запущен и мониторит жалобы");

  while (true) {
    try {
      await page.goto("https://grnd.gg/admin/complaints", { waitUntil: "networkidle" });

      // If we got redirected to a login page, refresh the session.
      const url = page.url();
      if (url.includes("discord.com/login") || url.includes("/login")) {
        console.warn("⚠️ Похоже, сессия истекла (редирект на логин). Пробую перелогиниться…");
        try { fs.unlinkSync("./auth.json"); } catch {}
        await login(page);
        await page.goto("https://grnd.gg/admin/complaints", { waitUntil: "networkidle" });
      }

      // SPA sometimes renders complaints a bit later on slow infra.
      await page.waitForSelector(".complaint", { timeout: 15000 }).catch(() => {});

      const complaints = await page.$$eval(".complaint", els =>
        els.map(el => ({ id: el.getAttribute("data-id"), text: el.innerText || "" }))
      );

      if (complaints.length === 0) {
        console.warn("⚠️ На странице 0 жалоб. Если это не норма — возможно, разлогинило или не догрузился список.");
      }

      for (const c of complaints) {
        const id = stableId(c.id, c.text);
        if (notifiedIds.has(id)) continue;

        const safeText = clampForDiscord(c.text);
        const message = `🚨 **Новая жалоба** (id: ${id})\n\`\`\`\n${safeText}\n\`\`\``;

        try {
          await postToWebhook(message);
          notifiedIds.add(id);
          fs.writeFileSync(NOTIFIED_FILE, JSON.stringify([...notifiedIds], null, 2));
          console.log("📨 Отправлено:", id);
        } catch (e) {
          // IMPORTANT: don't mark it as notified if webhook failed (Discord 400/429/etc)
          console.error("❌ Не отправилось (вебхук):", e.message);
        }
      }

    } catch (err) {
      console.error("❌ Ошибка:", err.message);
    }

    await new Promise(r => setTimeout(r, CHECK_INTERVAL));
  }
})();
const token = process.env.BOT_TOKEN;
const chatId = process.env.CHAT_ID;

if (!token || !chatId) {
  console.error("BOT_TOKEN ya CHAT_ID missing hai");
  process.exit(1);
}

const text = `Hourly update: ${new Date().toISOString()}`;

const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    chat_id: chatId,
    text,
  }),
});

const data = await res.json();
if (!res.ok || !data.ok) {
  console.error("Telegram API error:", data);
  process.exit(1);
}

console.log("Posted successfully:", data.result.message_id);

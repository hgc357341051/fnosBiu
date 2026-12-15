/* 临时验证脚本：用真实 bvid/cid 模拟 v1.0.7 下载链路，验证 HEAD 假大小假设 */
(async () => {
  const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
  const headers = { "User-Agent": UA, Referer: "https://www.bilibili.com/", Origin: "https://www.bilibili.com" };
  const bvid = "BV153uM6gEhu";
  const cid = "40705721552";

  // 1) playurl（不带 WBI 先试；无登录态通常可拿到低清晰度 dash 音频）
  const api = `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=4048`;
  let res = await fetch(api, { headers });
  let data = await res.json();
  console.log("playurl code:", data.code, data.message ?? "");
  const dash = data?.data?.dash;
  if (!dash) {
    console.log("no dash, resp:", JSON.stringify(data).slice(0, 300));
    return;
  }
  const audio = dash.audio?.[0];
  console.log("audio codecs:", audio?.codecs, "bandwidth:", audio?.bandwidth);
  const url = audio?.baseUrl;
  if (!url) {
    console.log("no audio baseUrl");
    return;
  }
  console.log("baseUrl host:", new URL(url).host);

  // 2) HEAD 探测（v1.0.7 旧逻辑：完全信任其 content-length）
  try {
    const h = await fetch(url, { method: "HEAD", headers });
    console.log("HEAD status:", h.status, "content-length:", h.headers.get("content-length"), "content-type:", h.headers.get("content-type"));
  } catch (e) {
    console.log("HEAD failed:", e.message);
  }

  // 3) GET Range bytes=0-0 探测（v1.0.8 新逻辑：Content-Range 总长为权威）
  try {
    const r = await fetch(url, { headers: { ...headers, Range: "bytes=0-0" } });
    console.log("GET 0-0 status:", r.status, "content-range:", r.headers.get("content-range"), "content-length:", r.headers.get("content-length"));
  } catch (e) {
    console.log("Range 0-0 failed:", e.message);
  }

  // 4) GET 前 18 字节（复现 v1.0.7 实际下载到的内容）
  try {
    const r = await fetch(url, { headers: { ...headers, Range: "bytes=0-17" } });
    const buf = Buffer.from(await r.arrayBuffer());
    console.log("GET 0-17 status:", r.status, "bytes:", buf.length, "hex:", buf.toString("hex"), "magic@4-8:", buf.subarray(4, 8).toString("latin1"));
  } catch (e) {
    console.log("Range 0-17 failed:", e.message);
  }

  // 5) 完整下载前 64KB 模拟分块，确认真实文件是合法 m4s
  try {
    const r = await fetch(url, { headers: { ...headers, Range: "bytes=0-65535" } });
    const buf = Buffer.from(await r.arrayBuffer());
    console.log("GET 0-65535 status:", r.status, "bytes:", buf.length, "content-range:", r.headers.get("content-range"), "magic@4-8:", buf.subarray(4, 8).toString("latin1"));
  } catch (e) {
    console.log("Range 64K failed:", e.message);
  }
})().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});

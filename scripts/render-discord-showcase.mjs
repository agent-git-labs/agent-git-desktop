import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

// Render the website artwork with the bridge's existing English labels and controls.
const icon = await readFile(resolve('website/assets/mark.svg'), 'utf8');
const iconUrl = `data:image/svg+xml;base64,${Buffer.from(icon).toString('base64')}`;
const output = resolve('website/assets/discord-showcase.png');
await mkdir(resolve('website/assets'), { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 1320 }, deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; background: transparent; color: #f2f3f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; -webkit-font-smoothing: antialiased; }
    .canvas { position: relative; width: 960px; height: 1320px; overflow: hidden; background: radial-gradient(ellipse at 26% 25%, #82a8ff16, transparent 58%), radial-gradient(ellipse at 78% 78%, #b4a5ee1f, transparent 53%); }
    .orbit { position: absolute; width: 950px; height: 950px; border: 1px solid #b4a5ee17; border-radius: 50%; top: 120px; left: -40px; }
    .orbit.second { width: 820px; height: 820px; top: 182px; left: 22px; }
    .window { position: absolute; top: 52px; left: 52px; width: 856px; border: 1px solid #555966; border-radius: 26px; background: #313338; box-shadow: 0 38px 65px #0005, 0 0 0 7px #b4a5ee05; overflow: hidden; }
    .thread-header { display: flex; gap: 21px; align-items: center; padding: 26px 32px; background: #2b2d31; border-bottom: 1px solid #1e1f2266; }
    .thread-icon { color: #adb0b9; font-size: 44px; font-weight: 400; line-height: 1; }
    .thread-title { font-size: 29px; line-height: 1.3; font-weight: 650; letter-spacing: -.6px; }
    .server { display: block; color: #a4a8b4; font-size: 21px; font-weight: 400; letter-spacing: 0; margin-top: 3px; }
    .thread-menu { margin-left: auto; color: #afb3bf; font-size: 28px; letter-spacing: 3px; }
    .messages { padding: 28px 30px 30px; }
    .author { display: flex; align-items: center; gap: 15px; margin-bottom: 17px; }
    .avatar { width: 48px; height: 48px; border-radius: 16px; display: grid; place-items: center; background: #25272d; border: 1px solid #b4a5ee22; }
    .avatar img { width: 30px; height: 30px; }
    .author-name { font-size: 25px; font-weight: 650; letter-spacing: -.3px; }
    .bot-label { background: #5865f2; border-radius: 5px; font-size: 13px; font-weight: 700; letter-spacing: .7px; padding: 4px 6px; }
    .time { font-size: 18px; color: #949ba4; }
    .message { margin-left: 64px; }
    .embed { border: 1px solid #484b53; border-left: 5px solid #95a5a6; background: #2b2d31; border-radius: 8px; padding: 20px 22px; }
    .embed + .embed { margin-top: 22px; }
    .embed.question, .embed.approval { border-left-color: #f0b232; }
    .heading { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; font-size: 23px; line-height: 1.4; font-weight: 650; letter-spacing: -.3px; }
    .heading .separator { color: #858997; font-weight: 400; }
    .status { font-weight: 400; color: #b2b8c3; font-size: 21px; }
    .question .status, .approval .status { color: #e6bd66; }
    p { margin: 12px 0 0; color: #d9dce2; font-size: 24px; line-height: 1.5; }
    code { font-family: 'SFMono-Regular', Consolas, monospace; font-size: 22px; }
    .command { padding: 13px 15px; background: #1e1f22; border: 1px solid #3b3d43; border-radius: 6px; margin-top: 14px; color: #d6d9e2; }
    .result { font-size: 21px; color: #a7aeb9; }
    .buttons { display: flex; gap: 10px; margin: 11px 0 24px; }
    .button { padding: 12px 20px; background: #4e5058; border-radius: 6px; color: #f2f3f5; font-size: 22px; line-height: 1.2; font-weight: 550; }
    .chevron { display: inline-block; width: 8px; height: 8px; margin: 0 12px 2px 0; border: solid #d3d6dd; border-width: 2px 2px 0 0; transform: rotate(45deg); }
    .options { margin-top: 16px; color: #d9dce2; font-size: 23px; line-height: 1.75; }
    .number { color: #939ba8; margin-right: 11px; font-variant-numeric: tabular-nums; }
    .hint { margin-top: 18px; font-size: 20px; color: #a2a9b5; }
    .approve { background: #248046; }
    .deny { background: #da373c; }
    .approval { margin-top: 22px; }
    .approval + .buttons { margin-bottom: 0; }
    .footer { padding: 0 30px 28px 94px; }
    .composer { display: flex; align-items: center; gap: 17px; border-radius: 10px; background: #383a40; padding: 16px 20px; color: #9096a2; font-size: 22px; }
    .plus { font-size: 27px; color: #aeb3bd; line-height: 1; }
    .smile { margin-left: auto; font-size: 24px; }
  </style></head><body><div class="canvas"><div class="orbit"></div><div class="orbit second"></div><div class="window">
    <div class="thread-header"><span class="thread-icon">#</span><div class="thread-title">refine-the-workspace<span class="server">agent-git-desktop</span></div><span class="thread-menu">···</span></div>
    <div class="messages"><div class="author"><div class="avatar"><img src="${iconUrl}" alt=""></div><span class="author-name">Agent Git</span><span class="bot-label">APP</span><span class="time">Today at 10:42</span></div><div class="message">
      <div class="embed tool"><div class="heading">Tool call <span class="separator">·</span> exec_command <span class="separator">·</span> <span class="status">Completed</span></div><div class="command"><code>npm run typecheck</code></div><p class="result">Type check completed successfully.</p></div><div class="buttons"><span class="button"><i class="chevron"></i>Expand details</span></div>
      <div class="embed question"><div class="heading">Question <span class="separator">·</span> Review focus <span class="separator">·</span> <span class="status">Waiting for you</span></div><p>Which part should we refine next?</p><div class="options"><div><span class="number">1.</span>Conversation layout</div><div><span class="number">2.</span>Step review</div></div><p class="hint">Respond in Agent Git.</p></div>
      <div class="embed approval"><div class="heading">Approval <span class="separator">·</span> Run checks <span class="separator">·</span> <span class="status">Waiting for you</span></div><p>Run the test suite before reviewing the diff.</p><div class="command"><code>npm test</code></div></div><div class="buttons"><span class="button approve">Allow once</span><span class="button deny">Deny</span></div>
    </div></div><div class="footer"><div class="composer"><span class="plus">⊕</span>Message #refine-the-workspace<span class="smile">☺</span></div></div>
  </div></div></body></html>`);
  await page.evaluate(() => document.fonts.ready);
  const bounds = await page.locator('.window').boundingBox();
  if (!bounds || bounds.y + bounds.height > 1290) throw new Error(`The Discord artwork exceeds its canvas: ${JSON.stringify(bounds)}`);
  await page.screenshot({ path: output, omitBackground: true });
  console.log(JSON.stringify({ output, width: 1920, height: 2640, panel: bounds }));
} finally {
  await browser.close();
}

const {chromium}=require('/opt/homebrew/lib/node_modules/openclaw/node_modules/playwright-core');
const assert=require('node:assert/strict');
(async()=>{
 let input='';for await(const chunk of process.stdin)input+=chunk;const cfg=JSON.parse(input);
 const browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 try {
 const page=await browser.newPage({httpCredentials:cfg.credentials});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(cfg.host);await page.locator('#agentCount').filter({hasText:'657'}).waitFor();
 assert.equal(await page.locator('#replyRate').textContent(),'0.15%');
 assert.match(await page.locator('#replyRate').locator('..').innerText(),/Interested Reply Rate/);
 await page.locator('.tab[data-view="email-operations"]').click();
 await page.waitForFunction(()=>document.getElementById('emailConfirmedReplies').textContent==='10');
 assert.equal(await page.locator('#emailInterestedReplies').textContent(),'1');
 assert.match(await page.locator('#replyAuditStatus').textContent(),/historical snapshot/);
 assert.doesNotMatch(await page.locator('body').innerText(),/NaN/);
 assert.deepEqual(errors,[]);
 assert.equal(await page.locator('.compact-lead-metrics article').count(),6);
 assert.equal(await page.locator('#emailBotCounts article').count(),3);
 assert.equal(await page.locator('#replyChart, #emailSent, #emailReplyRateValue').count(),0);
 assert.doesNotMatch(await page.locator('#emailBotCounts').innerText(),/Unknown/);
 const positions=await page.locator('.compact-lead-metrics article').evaluateAll(es=>es.map(e=>Math.round(e.getBoundingClientRect().top)));
 assert.equal(new Set(positions).size,1);
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
 await page.setViewportSize({width:1280,height:720});
 await page.screenshot({path:cfg.screenshot,fullPage:false});
 // Missing telemetry must show unavailable, not a false zero or NaN.
 await page.route('**/api/email-operations',r=>r.fulfill({json:{mode:'production-only',metrics:{sent:823,replyRate:null},engagement:{available:false},events:[],byBot:[]}}));
 await page.evaluate(()=>refreshEmailOperations());
 assert.equal(await page.locator('#emailConfirmedReplies').textContent(),'—');
 assert.equal(await page.locator('#emailInterestedReplies').textContent(),'—');
 console.log(JSON.stringify({cards:{confirmedReplies:10,interestedReplyRate:'0.15%',interestedReplies:1},missingEvidence:'unavailable',browserErrors:errors,screenshot:cfg.screenshot}));
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exit(1)});

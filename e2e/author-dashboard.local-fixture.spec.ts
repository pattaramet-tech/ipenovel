import {expect,test,type Page} from "@playwright/test";

// Local static browser fixture only: all RPCs mocked, no auth cookies,
// real user accounts, external services or financial mutations.
const target=new URL(process.env.E2E_BASE_URL??"https://invalid.example");
test.skip(target.protocol!=="http:"||target.hostname!=="127.0.0.1","Loopback-only UI fixture");
const money={grossSatang:"16000",couponSatang:"1000",pointsSatang:"0",netSatang:"15000",authorSatang:"8000",refundSatang:"10000",reversedAuthorSatang:"5000",recognizedAuthorSatang:"3000",saleCount:2,reversalCount:1};
async function mock(page:Page,role:"author"|"user",requests:{name:string;input:any}[]){
  await page.route("**/*",async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==target.origin)return route.abort();
    if(!url.pathname.startsWith("/api/trpc/"))return route.continue();
    const batch=url.searchParams.get("batch")==="1";
    const raw=route.request().method()==="POST"?route.request().postData():url.searchParams.get("input");
    const parsed=JSON.parse(raw??"{}");
    const payload=decodeURIComponent(url.pathname.split("/api/trpc/")[1]).split(",").map((name,i)=>{
      const input=(batch?parsed[i]?.json:parsed.json)??{};
      requests.push({name,input});
      let value:unknown=null;
      if(name==="auth.me")value={id:11,role,name:"Fixture Author",openId:"fixture-author"};
      if(name==="auth.sessions.list")value={readerSessionControls:false,sessions:[]};
      if(name==="auth.googleConnectionCutoffStatus")value={needsConnection:false,accountMerged:false};
      if(name==="cart.get")value=[];
      if(name==="authorDashboard.overview")value={accountId:11,periodStart:input.periodStart??"2026-12-01",periodEnd:"2026-12-16",currentPeriod:"2026-12-01",firstCapturedPeriod:"2026-11-16",coverage:"prospective_only",payoutReady:false,totals:money,bySource:[{sourceType:"wallet_chapter",...money,recognizedAuthorSatang:"0",saleCount:1},{sourceType:"order_item",...money,recognizedAuthorSatang:"3000",saleCount:1}],closed:null,closedTotalSatang:"-100",rate:{current:{shareBps:5000},next:{shareBps:6500,effectiveDate:"2026-12-16"}}};
      if(name==="authorDashboard.novels")value={accountId:11,periodStart:input.periodStart,rows:[{...money,id:7,title:input.novelId?"แพ็กทดสอบ":"นิยายทดสอบชื่อยาวมากสำหรับตรวจหน้าจอมือถือและการตัดบรรทัด",sourceType:input.novelId?"order_item":null}],nextCursor:null};
      if(name==="authorDashboard.settlements")value={accountId:11,rows:[{id:1,periodStart:"2026-11-16",periodEnd:"2026-12-01",settledAuthorSatang:"-100",saleCount:0,reversalCount:1,lateCount:1}],nextCursor:null,payoutReady:false};
      if(name==="authorPayout.mine")value={accountId:11,rows:[],nextCursor:null,transferSupported:false};
      if(name==="authorBankProfile.get")value={configured:true,bankName:"Test Bank",last4:"5678",revision:1};
      return {result:{data:{json:value}}};
    });
    await route.fulfill({json:batch?payload:payload[0]});
  });
}
test("@local-fixture author dashboard responsive and read-only",async({page})=>{
  const requests:{name:string;input:any}[]=[];
  await mock(page,"author",requests);
  for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:900});
    await page.goto("/author/dashboard");
    const root=page.getByTestId("author-dashboard");
    await expect(root.getByRole("heading",{name:"รายได้ของฉัน"})).toBeVisible();
    await expect(root.getByText("•••• 5678")).toBeVisible();
    await expect(root.getByRole("button",{name:"ดูรายละเอียดตอนและแพ็ก"})).toBeVisible();
    expect(await root.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
    await root.getByRole("button",{name:"ดูรายละเอียดตอนและแพ็ก"}).click();
    await expect(root.getByText("แพ็กทดสอบ")).toBeVisible();
    await root.getByRole("button",{name:"กลับไปรายชื่อนิยาย"}).click();
    await expect(root.getByRole("button",{name:"ดูรายละเอียดตอนและแพ็ก"})).toBeVisible();
    console.log("AUTHOR08_VIEWPORT_PASS="+width);
  }
  expect(requests.filter(r=>r.name.startsWith("authorDashboard.")||r.name==="authorBankProfile.get").every(r=>r.input.expectedAccountId===11)).toBe(true);
});
test("@local-fixture reader cannot render or fetch author dashboard",async({page})=>{
  const requests:{name:string;input:any}[]=[];
  await mock(page,"user",requests);
  await page.goto("/author/dashboard");
  await expect(page.getByText("หน้านี้สำหรับบัญชีนักเขียนเท่านั้น")).toBeVisible();
  expect(requests.some(r=>r.name.startsWith("authorDashboard.")||r.name==="authorBankProfile.get")).toBe(false);
});

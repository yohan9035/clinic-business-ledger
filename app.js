"use strict";
// 다른 사이트가 택스차트를 몰래 틀(iframe) 안에 넣어 클릭을 유도하지 못하게 막음 (클릭재킹 방지)
if(window.top !== window.self){
  document.documentElement.style.display = "none";
  try { window.top.location.replace(window.location.href); } catch {}
  throw new Error("framed");
}
const date = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Seoul",year:"numeric",month:"numeric"}).formatToParts();
const currentYear = +date.find(part => part.type === "year").value;
const currentMonth = +date.find(part => part.type === "month").value;
const months = Array.from({length:12},(_,i)=>i+1);
const types = {sales:{title:"매출",label:"매출 항목",count:5},vsales:{title:"과세 매출",label:"과세 매출 항목",count:3},card:{title:"카드 비용",label:"카드명",count:5},transfer:{title:"계좌이체 비용",label:"비용 항목",count:10}};
const storageKey = "clinic-business-ledger-v1";
const blank = {name:"",amount:""};
const view = document.querySelector("#view");
const yearSelect = document.querySelector("#year");
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
// 저장된 장부의 칸 수가 비정상적으로 커도 화면이 멈추지 않게 하는 상한 (한 달·항목별 칸 수, 정기결제 수, 한 달 자산 수)
const MAX_ROWS = 500, MAX_RULES = 1000;
// Fill in missing parts so older or damaged saved data cannot break the page.
function normalize(raw){
  const source = isObject(raw) ? raw : {};
  return {
    vat: isObject(source.vat) ? source.vat : {},
    entries: isObject(source.entries) ? source.entries : {},
    rules: Array.isArray(source.rules) ? source.rules.filter(isObject).slice(0,MAX_RULES) : [],
    tax: isObject(source.tax) ? source.tax : {},
    carryAssets: Array.isArray(source.carryAssets) ? source.carryAssets.filter(isObject) : [],
    depResets: isObject(source.depResets) ? source.depResets : {},
    ...(isObject(source.taxBy) ? {taxBy: source.taxBy} : {})
  };
}
let data = normalize(null);
let year = currentYear;
let month = currentMonth;
let tab = "entry";
const money = number => number.toLocaleString("ko-KR") + "원";
const numeric = value => Number(value) || 0;
const fmt = value => value === "" ? "" : numeric(value).toLocaleString("ko-KR");
const rate = (sales,income) => sales > 0 ? (100*income/sales).toFixed(1)+"%" : "—";
const safe = value => String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const digits = value => value.replace(/\D/g,"").slice(0,13);
const stamp = (y,m) => y*12+m-1;
const key = (y,m) => y+"-"+m;
// Cloud saving: changes are grouped and sent to Supabase shortly after typing stops.
let user = null;
let adminRole = null;      // "master" | "viewer" | null
let adminName = "";
// 공동명의 장부: {owner, member, isOwner, myShare, otherShare, partnerId, partnerName} 또는 null
let joint = null;
let myProfile = null;      // 로그인한 원장의 사업장 정보 (상호·원장 이름)
let jointBase = null;       // 마지막으로 서버와 맞춘 장부의 updated_at
let jointSnapshot = "";     // 그때의 장부 내용 (합치기 기준)
const shareOf = v => Math.max(0, Math.min(100, Number(v) || 0)) / 100;
// 개인별 세금 설정: 공동명의면 원장님마다 따로 보관
function taxRoot(){
  if(!joint) return data.tax;
  const uid = joint.member || user?.id;
  data.taxBy ??= {};
  return data.taxBy[uid] ??= {};
}
// 세 갈래 합치기: 기준(base)에서 내가 바꾼 칸만 최신 장부(remote)에 덮어씀
const sameJson = (a,b) => JSON.stringify(a) === JSON.stringify(b);
function merge3(base, local, remote){
  if(sameJson(local, base)) return remote;
  if(sameJson(remote, base)) return local;
  if(isObject(local) && isObject(remote) && !Array.isArray(local) && !Array.isArray(remote)){
    const out = {};
    new Set([...Object.keys(remote), ...Object.keys(local)]).forEach(k=>{
      const v = merge3(isObject(base) ? base[k] : undefined, local[k], remote[k]);
      if(v !== undefined) out[k] = v;
    });
    return out;
  }
  return local;
}
let viewingMember = null;  // {id,email,readOnly} while an admin opens a member ledger
const adminCache = {members:null,analysis:null,admins:null,managers:null,logs:null,usage:null};
let memberFilter = "";
const adminFlag = "taxchart-admin-login";
let saveTimer = null;
let saving = false;
let dirty = false;
let saveBlockedNotified = false;
function save(){
  if(!user) return;
  if(adminRole && (!viewingMember || viewingMember.readOnly)) return;
  dirty = true;
  setStatus("저장 중…");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush,700);
}
// 공동 장부 저장: 그사이 다른 원장님이 바꿨으면 최신 장부에 내 변경만 합쳐서 다시 저장
async function saveJoint(){
  for(let attempt=0; attempt<3; attempt++){
    const sending = JSON.parse(JSON.stringify(data));
    const {data:rows, error} = await db.rpc("save_joint_ledger",{payload:sending, base:jointBase});
    if(error) return error;
    const r = Array.isArray(rows) ? rows[0] : rows;
    if(r?.ok){ jointBase = r.updated_at; jointSnapshot = JSON.stringify(sending); return null; }
    const remote = normalize(r?.data);
    const merged = normalize(merge3(jointSnapshot ? JSON.parse(jointSnapshot) : {}, data, remote));
    jointBase = r?.updated_at || null;
    jointSnapshot = JSON.stringify(remote);
    data = merged;
    if(user && !document.querySelector("input:focus,textarea:focus")) render();
  }
  return {message:"공동 장부를 저장하지 못했습니다. 새로고침 후 다시 시도해 주세요."};
}
async function flush(){
  clearTimeout(saveTimer);
  if(!user || !dirty) return;
  if(saving){ saveTimer = setTimeout(flush,300); return; }
  saving = true;
  dirty = false;
  const owner = user.id;
  const target = viewingMember?.id;
  let error;
  try {
    if(target && viewingMember?.depOnly) ({error} = await db.rpc("admin_save_dep_resets",{target,resets:data.depResets||{}}));
    else if(target) ({error} = await db.rpc("admin_save_ledger",{target,payload:data}));
    else if(joint) error = await saveJoint();
    else ({error} = await db.from("ledgers").upsert({user_id:owner,data,updated_at:new Date().toISOString()}));
  } catch(problem) { error = problem; }
  saving = false;
  if(!user || user.id !== owner) return;
  if(error){
    dirty = true;
    // 권한·로그인 문제는 다시 시도해도 안 되므로 멈추고 알려 준다.
    const detail = `${error.code||""} ${error.message||""}`;
    if(/42501|row-level security|foreign key|PGRST301|JWT|권한/i.test(detail)){
      if(!(await stillCurrentSession())){ forceLogout(sessionLostMessage()+" 이 기기에서 입력한 마지막 내용은 저장되지 않았을 수 있습니다."); return; }
      setStatus("저장할 수 없음 · 다시 로그인해 주세요");
      if(!saveBlockedNotified){
        saveBlockedNotified = true;
        alert("저장 권한이 없습니다. 이용 승인이 취소되었거나 로그인이 만료되었을 수 있습니다.\n로그아웃한 뒤 다시 로그인해 주세요. 계속 안 되면 택스닥터로 문의해 주세요.");
      }
      return;
    }
    setStatus("저장 실패 · 인터넷 연결을 확인하세요");
    saveTimer = setTimeout(flush,5000);
  } else if(dirty){
    saveTimer = setTimeout(flush,300);
  } else {
    setStatus("클라우드에 저장됨");
  }
}
window.addEventListener("beforeunload",event=>{
  if(dirty || saving){ flush(); event.preventDefault(); event.returnValue = ""; }
});
function recurring(y,m,i){
  const time = stamp(y,m);
  return data.rules.find(rule => rule.slot===i && rule.start<=time && (rule.end===null || time<=rule.end));
}
function entryCount(y,m,type){
  const monthEntries=data.entries[key(y,m)];
  let count=Math.max(types[type].count,numeric(monthEntries?.counts?.[type]));
  for(const slot of Object.keys(monthEntries?.[type] ?? {})){
    count=Math.max(count,numeric(slot)+1);
  }
  if(type==="transfer"){
    const time=stamp(y,m);
    for(const rule of data.rules){
      if(rule.start<=time && (rule.end===null || time<=rule.end)) count=Math.max(count,numeric(rule.slot)+1);
    }
  }
  return Math.min(count,MAX_ROWS);
}
function field(y,m,type,i){
  const rule = type==="transfer" ? recurring(y,m,i) : undefined;
  const manual = data.entries[key(y,m)]?.[type]?.[i];
  return {name:manual?.name ?? rule?.name ?? "", amount:manual?.amount ?? rule?.amount ?? ""};
}
function payrollFor(y,m){
  return data.entries[key(y,m)]?.payroll ?? {};
}
// 2026 reference rates. Staff estimates apply a single base to the payroll total.
const insuranceRates = {pension:0.095,health:0.0719,care:0.009448,employment:0.0115,accident:0.0066};
// 국민연금 기준소득월액 상한 (1인당): 2026년 6월까지 637만 원, 7월부터 659만 원
const pensionCap = m => m<7 ? 6370000 : 6590000;
// 상한을 넘는 직원(페이닥터 등)이 있으면, 그 직원들은 1인당 상한까지만 국민연금·건강보험 기준으로 잡는다.
function highEarners(payroll,m){
  const gross=numeric(payroll.gross);
  const on=payroll.highOn==="1";
  const count=on ? Math.max(0,Math.floor(numeric(payroll.highCount))) : 0;
  const highGross=on ? Math.min(numeric(payroll.highGross),gross) : 0;
  if(!count || !highGross) return {active:false,gross,pensionBase:gross,healthBase:gross};
  const normal=gross-highGross;
  const pensionHigh=Math.min(highGross,count*pensionCap(m));
  const healthHigh=Math.min(highGross,count*healthBaseLimits.max);
  return {active:true,count,highGross,gross,pensionBase:normal+pensionHigh,healthBase:normal+healthHigh,
    saved:highGross-pensionHigh,underCap:highGross<count*pensionCap(m)};
}
function employerInsurance(payroll,m){
  const h=highEarners(payroll,m);
  return {
    pension:Math.floor(h.pensionBase*insuranceRates.pension/2),
    health:Math.floor(h.healthBase*insuranceRates.health/2),
    care:Math.floor(h.healthBase*insuranceRates.care/2),
    employment:Math.floor(h.gross*insuranceRates.employment),
    accident:Math.floor(h.gross*insuranceRates.accident)
  };
}
function insuranceTotal(parts){
  return Object.values(parts).reduce((sum,amount)=>sum+amount,0);
}
// 사업주 경비 = 세전 급여총합계 + 사업주 부담 4대보험(국민연금·건강·장기요양·고용·산재).
// 예전에 급여총합계 없이 차인지급액만 넣은 달은 그 금액을 급여로 대신 씁니다.
function payrollAmounts(payroll,m){
  const gross=numeric(payroll.gross);
  const wages=gross || numeric(payroll.net);
  const parts=employerInsurance(payroll,m);
  const estimate=insuranceTotal(parts);
  return {wages,estimate,parts,cost:wages+estimate};
}
function payrollBreakdown(payroll){
  const result=payrollAmounts(payroll,month);
  const h=highEarners(payroll,month);
  const p=result.parts;
  const note=h.active
    ? (h.underCap
      ? `<p class="hint warn">입력한 급여총액 합계가 1인당 ${pensionCap(month)/10000}만 원보다 적어 상한이 적용되지 않았습니다. 상한을 넘는 직원만 입력했는지 확인해 주세요.</p>`
      : `<p class="hint ok">상한을 넘는 직원 ${h.count}명은 국민연금을 1인당 ${pensionCap(month)/10000}만 원까지만 계산했습니다. 사업주 부담 국민연금이 월 ${money(Math.floor(h.saved*insuranceRates.pension/2))} 줄었습니다.</p>`)
    : "";
  return `<dl class="payroll-breakdown">
    <div><dt>사업주 부담 국민연금</dt><dd>${money(p.pension)}</dd></div>
    <div><dt>사업주 부담 건강보험·장기요양</dt><dd>${money(p.health+p.care)}</dd></div>
    <div><dt>사업주 부담 고용보험·산재보험</dt><dd>${money(p.employment+p.accident)}</dd></div>
    <div><dt>직원분 사업주 부담 보험료 추정액 합계</dt><dd>${money(result.estimate)}</dd></div>
    <div><dt>세전 급여총합계</dt><dd>${money(result.wages)}</dd></div>
    <div><dt>월 비용 반영액 (세전 급여총합계 + 사업주 부담 보험료)</dt><dd>${money(result.cost)}</dd></div>
  </dl>${note}`;
}
// 2026년 건강보험 보수월액 하한·상한 (보건복지부 고시, 2026년 1월분부터)
const healthBaseLimits = {min:280667,max:127725731};
function ownerInsurance(annualIncome,displayMonth){
  const base=Math.max(0,annualIncome/12);
  // 국민연금 기준소득월액 하한·상한: 2026년 6월까지 40만~637만 원, 7월부터 41만~659만 원
  const pensionMin=displayMonth<7?400000:410000;
  const pensionMax=displayMonth<7?6370000:6590000;
  const pensionBase=Math.min(pensionMax,Math.max(pensionMin,Math.floor(base/1000)*1000));
  const healthBase=Math.min(healthBaseLimits.max,Math.max(healthBaseLimits.min,Math.floor(base)));
  const health=Math.floor(healthBase*insuranceRates.health);
  return {
    pension:Math.floor(pensionBase*insuranceRates.pension),
    health,
    // 장기요양보험료 = 건강보험료 × (0.9448% ÷ 7.19%)
    care:Math.floor(health*insuranceRates.care/insuranceRates.health)
  };
}
// ---------- 개업일 · 사업준비비용 ----------
// 개업일은 사업자등록증의 개업연월일. 개업 예정일(미래 날짜)도 입력할 수 있음.
let openedOverride; // 관리자 소득률 분석에서 회원별 개업일을 잠시 끼워 넣을 때 사용
function ledgerOpened(){
  if(openedOverride!==undefined) return openedOverride;
  if(viewingMember) return viewingMember.opened||null;
  return myProfile?.opened_on||null;
}
function openingPoint(){
  const found=/^(\d{4})-(\d{2})/.exec(String(ledgerOpened()||""));
  return found?{y:+found[1],m:+found[2]}:null;
}
// 개업한 달보다 앞선 달 = 개업 준비기간
const beforeOpening=(y,m)=>{ const o=openingPoint(); return Boolean(o) && stamp(y,m)<stamp(o.y,o.m); };
// 개업 전 연도(들)에 쓴 비용을 개업연도로 넘길 금액
function prepCarry(y){
  const o=openingPoint();
  if(!o || o.y!==y) return {total:0,years:[]};
  const list=[];
  for(let py=Math.min(firstYear,y);py<y;py++){
    const amount=months.reduce((sum,m)=>sum+baseSummary(py,m).cost,0);
    if(amount>0) list.push({year:py,amount});
  }
  return {total:list.reduce((sum,item)=>sum+item.amount,0),years:list};
}
// 이 해에서 개업 전 달의 수 (0~12)
function preOpeningMonths(y){
  const o=openingPoint();
  if(!o || y>o.y) return 0;
  return y<o.y?12:o.m-1;
}
function yearLedger(y){
  const settings=taxRoot()[y] ?? {};
  const recorded=months.map(m=>({...baseSummary(y,m),preOpening:beforeOpening(y,m)}));
  const o=openingPoint();
  const carry=settings.prepCarry==="off"?{total:0,years:[]}:prepCarry(y);
  if(carry.total){
    const i=o.m-1, row=recorded[i];
    const items=carry.years.map(c=>({type:"사업준비비용",name:`${c.year}년 개업 전 지출 (개업연도 비용으로 합산)`,amount:c.amount}));
    recorded[i]={...row,cost:row.cost+carry.total,income:row.income-carry.total,recurringTotal:row.recurringTotal+carry.total,costItems:[...row.costItems,...items]};
  }
  const preYear=Boolean(o) && y<o.y;
  let projection=forecast(recorded,settings,y,preOpeningMonths(y));
  // 개업 전 연도: 비용은 개업연도로 넘어가므로 이 해의 사업소득 계산에서는 빼 둠
  if(preYear) projection={...projection,cost:0,income:projection.sales};
  // Use income before the estimated owner premium so the premium does not affect its own calculation.
  const businessIncome=projection.income;
  // 공동명의: 사업소득을 손익분배비율로 나눠 원장님마다 보험료를 추정
  const myShare=joint?shareOf(joint.myShare):1, otherShare=joint?shareOf(joint.otherShare):0;
  const annualIncome=Math.round(businessIncome*myShare);
  const zero={pension:0,health:0,care:0};
  const owner=months.map(m=>annualIncome>0?ownerInsurance(annualIncome,m):zero);
  const partnerIncome=Math.round(businessIncome*otherShare);
  const partner=months.map(m=>joint&&partnerIncome>0?ownerInsurance(partnerIncome,m):zero);
  const ownerCosts=owner.reduce((sum,part)=>sum+part.health+part.care,0)+partner.reduce((sum,part)=>sum+part.health+part.care,0);
  const ownerPension=owner.reduce((sum,part)=>sum+part.pension,0);
  const rows=recorded.map((row,i)=>{
    const ownerItems=[
      {type:"원장 보험료",name:joint?"내 건강보험 추정액":"건강보험 추정액",amount:owner[i].health},
      {type:"원장 보험료",name:joint?"내 장기요양보험 추정액":"장기요양보험 추정액",amount:owner[i].care},
      {type:"원장 보험료",name:"공동원장 건강·장기요양 추정액",amount:partner[i].health+partner[i].care}
    ].filter(item=>item.amount);
    const cost=row.cost+ownerItems.reduce((sum,item)=>sum+item.amount,0);
    return {...row,cost,income:row.sales-cost,costItems:[...row.costItems,...ownerItems]};
  });
  return {annualIncome,businessIncome,myShare,owner,ownerCosts,ownerPension,rows,carry,preYear,opening:o,
    projection:{...projection,cost:projection.cost+ownerCosts,income:projection.income-ownerCosts}};
}
function ownerBreakdown(ledger){
  const estimate=ledger.owner[month-1];
  const monthlyTotal=insuranceTotal(estimate);
  return `<dl class="payroll-breakdown">
    <div><dt>${joint?`계산에 사용한 내 몫 사업소득 (${Number(joint.myShare)}%)`:"계산에 사용한 연간 사업소득"}</dt><dd>${money(ledger.annualIncome)}</dd></div>
    <div><dt>${month}월 국민연금 추정액</dt><dd>${money(estimate.pension)}</dd></div>
    <div><dt>${month}월 건강보험·장기요양</dt><dd>${money(estimate.health+estimate.care)}</dd></div>
    <div><dt>${month}월 본인분 합계</dt><dd>${money(monthlyTotal)}</dd></div>
  </dl><p class="hint">${joint?`공동명의 장부라 사업소득을 손익분배비율로 나눠 원장님마다 따로 추정합니다. 공동원장님의 건강·장기요양 추정액도 비용에 함께 넣습니다.`:`연간 추정 합계 ${money(ledger.ownerCosts+ledger.ownerPension)} · 원장 본인분 보험료 차감 전 예상 사업소득 기준`}</p>`;
}
function previousMonth(y,m){
  return m===1 ? {y:y-1,m:12} : {y,m:m-1};
}
function copyPreviousPayroll(){
  const prev=previousMonth(year,month);
  const source=payrollFor(prev.y,prev.m);
  if(!source.gross && !source.net) return;
  const values=data.entries[key(year,month)] ??= {};
  const current=values.payroll ?? {};
  if((current.gross || current.net) && !confirm(`${month}월에 이미 입력한 인건비가 있습니다. ${prev.m}월 금액으로 바꿀까요?`)) return;
  values.payroll={gross:source.gross ?? "",net:source.net ?? "",highOn:source.highOn ?? "",highCount:source.highCount ?? "",highGross:source.highGross ?? ""};
  save();
  render();
  view.querySelector("[data-copy-payroll]")?.focus({preventScroll:true});
}
function clearPayroll(){
  const values=data.entries[key(year,month)];
  if(!values?.payroll) return;
  if(!confirm(`${month}월 인건비를 삭제할까요?`)) return;
  delete values.payroll;
  save();
  render();
  view.querySelector("[data-copy-payroll]")?.focus({preventScroll:true});
}
function payrollPanel(ledger){
  const payroll=payrollFor(year,month);
  const input=(id,label)=>`<label>${label}<input data-payroll="${id}" inputmode="numeric" placeholder="0원" value="${fmt(payroll[id]??"")}"></label>`;
  const prev=previousMonth(year,month);
  const prevPayroll=payrollFor(prev.y,prev.m);
  const hasPrev=Boolean(prevPayroll.gross || prevPayroll.net);
  const copyButton=`<button class="soft copy-prev" data-copy-payroll ${hasPrev?"":"disabled"} title="${hasPrev?`${prev.y}년 ${prev.m}월 급여총합계 ${money(numeric(prevPayroll.gross||prevPayroll.net))}`:`${prev.y}년 ${prev.m}월에 입력된 인건비가 없습니다`}">전월 동일</button>`;
  const hasPayroll=Boolean(payroll.gross || payroll.net);
  const clearButton=`<button class="soft delete-row copy-prev" data-clear-payroll ${hasPayroll?"":"disabled"} aria-label="${month}월 인건비 삭제">삭제</button>`;
  return `<section class="panel wide payroll"><div class="panelhead"><div><div class="entry-panel-title"><h3>인건비와 사대보험</h3>${copyButton}${clearButton}</div>
    <p class="hint">급여대장에 있는 전체 직원의 <b>급여총합계(세전)</b>를 입력하세요. 사업주 경비는 <b>세전 급여총합계 + 사업주가 부담하는 4대보험료</b>(국민연금·건강보험·장기요양·고용보험·산재보험)로 계산해 선택한 달의 비용에 반영합니다.</p></div></div>
    <div class="payroll-fields taxfields">
      ${input("gross","급여총합계 (세전)")}
    </div>
    <div class="highearner">
      <label class="checkline"><input type="checkbox" data-payroll-high ${payroll.highOn==="1"?"checked":""}>월급여가 ${pensionCap(month)/10000}만원을 넘는 직원이 있다면 체크해주세요</label>
      <div class="highfields" ${payroll.highOn==="1"?"":"hidden"}>
        <p class="hint">국민연금은 직원 1명당 <b>기준소득월액 상한</b>까지만 보험료를 냅니다. (2026년 6월까지 637만 원, 7월부터 659만 원) 페이닥터처럼 한 달 급여(세전)가 상한을 넘는 직원이 있으면 그 직원들의 <b>인원수</b>와 <b>급여총액 합계</b>를 넣어 주세요. 그 직원들은 상한액까지만 국민연금을 계산해 비용이 실제에 가깝게 잡힙니다.</p>
        <p class="hint">위의 <b>급여총합계</b>에는 이 직원들의 급여도 포함된 전체 금액을 그대로 두세요. 고용보험·산재보험은 상한이 없어 전체 급여로 계산합니다.</p>
        <div class="taxfields"><label>상한 넘는 직원 수<input data-payroll="highCount" inputmode="numeric" placeholder="예: 1명" value="${fmt(payroll.highCount??"")}"></label><label>그 직원들의 급여총액 합계 (세전)<input data-payroll="highGross" inputmode="numeric" placeholder="0원" value="${fmt(payroll.highGross??"")}"></label></div>
      </div>
    </div>
    <div id="payrollResult" aria-live="polite">${payrollBreakdown(payroll)}</div>
    <p class="hint">직원 부담 보험료와 급여 원천세는 세전 급여에서 떼어 대신 내는 돈이라 세전 급여총합계에 이미 들어 있으므로 따로 더하지 않습니다. 2026년 상시근로자 150인 미만 보건업 기준을 급여총합계에 일괄 적용했습니다. 직원별 가입 여부, 비과세 보수, 하한과 지원금에 따라 실제 고지액은 달라집니다.</p>
    <div class="owner-insurance"><h4>원장 본인분 보험료 추정</h4>
      <div id="ownerResult" aria-live="polite">${ownerBreakdown(ledger)}</div>
      <p class="hint">연간 사업소득을 12개월로 나눠 2026년 기준 국민연금, 건강보험과 장기요양을 추정합니다. 건강보험 실제 고지액은 신고소득 적용 시점과 최저 보수 기준 등에 따라 달라집니다. 건강보험·장기요양은 해당 월 비용에, 국민연금은 연간 소득공제에 반영됩니다. 기존에 직접 입력한 같은 보험료가 있다면 중복 반영 여부를 확인하세요.</p>
    </div>
  </section>`;
}
// ---------- 감가상각 자산 ----------
// 정률법 상각률 (법인세법 시행규칙 별표4, 소득세법 준용). 기구·비품 기준내용연수 5년.
const assetRates = {4:0.528,5:0.451,6:0.394};
const assetMethods = {card:"카드",transfer:"계좌이체"};
const newAsset = () => ({name:"",amount:"",method:"card",life:"5"});
function assetList(y,m){
  const list=data.entries[key(y,m)]?.assets;
  return Array.isArray(list) ? list.slice(0,MAX_ROWS) : [];
}
// Yearly depreciation for one asset: first year prorated from the purchase month,
// then the declining-balance rate on the remaining book value. When the remainder
// would fall to 5% of cost or less, the rest (minus a 1,000원 memo value) is expensed.
function depreciationSchedule(asset,y0,m0){
  const cost=numeric(asset.amount);
  const life=assetRates[asset.life]?+asset.life:5;
  const rate=assetRates[life];
  const memo=Math.min(Math.floor(cost*0.05),1000);
  const schedule=[];
  let book=cost;
  for(let y=y0; book>memo && schedule.length<30; y++){
    const start=y===y0?m0:1;
    let amount=Math.floor(book*rate*(13-start)/12);
    if(book-amount<=cost*0.05) amount=book-memo;
    schedule.push({year:y,start,amount});
    book-=amount;
  }
  return schedule;
}
function monthlyShare(entry,m){
  if(!entry || m<entry.start) return 0;
  const count=13-entry.start;
  const base=Math.floor(entry.amount/count);
  return m===12 ? entry.amount-base*(count-1) : base;
}
// 예전 "기존 자산 이월 등록" 데이터를 2026년 1월 리셋으로 옮길 때만 쓰는 계산
const CARRY_YEAR = 2026;
function parseYm(value){
  const match=/^(\d{4})-(\d{1,2})$/.exec(String(value||""));
  if(!match) return null;
  const y=+match[1], m=+match[2];
  return m>=1 && m<=12 ? {y,m} : null;
}
// 2025년 말 미상각잔액: 직접 입력값, 없으면 취득 연월부터 정률법 월할로 계산
function carryBook(asset){
  const cost=numeric(asset.cost);
  if(String(asset.book??"")!=="") return {value:Math.min(numeric(asset.book),cost||Infinity),auto:false};
  const ym=parseYm(asset.acquired);
  if(!cost || !ym || ym.y>=CARRY_YEAR) return null;
  const used=depreciationSchedule({amount:cost,life:asset.life},ym.y,ym.m).filter(row=>row.year<CARRY_YEAR).reduce((t,row)=>t+row.amount,0);
  return {value:cost-used,auto:true};
}
// 예전 "기존 자산 이월 등록" 데이터 → 2026년 1월 리셋 잔액으로 옮김 (계산 결과를 유지)
function migrateCarry(d){
  if(!d.carryAssets?.length) return false;
  const existing=d.depResets[CARRY_YEAR];
  if(!(existing && String(existing.book??"")!=="")){
    const total=d.carryAssets.reduce((t,asset)=>t+(carryBook(asset)?.value||0),0);
    if(total>0) d.depResets[CARRY_YEAR]={book:String(total),life:"5"};
  }
  d.carryAssets=[];
  return true;
}
function allAssets(){
  const found=[];
  for(const [k,values] of Object.entries(data.entries)){
    const match=/^(\d+)-(\d+)$/.exec(k);
    if(!match || !Array.isArray(values?.assets)) continue;
    values.assets.slice(0,MAX_ROWS).forEach((asset,i)=>{
      if(isObject(asset) && numeric(asset.amount)>0) found.push({asset,index:i,y:+match[1],m:+match[2]});
    });
  }
  return found;
}
// ---------- 감가상각 리셋 ----------
// 어느 해 1월에 전년도 말 잔액(미상각잔액 합계)을 넣으면, 그해 이전에 산 자산의 자동 상각 대신
// 그 잔액에 상각률을 곱한 한도액으로 1월부터 다시 상각한다. 다음 리셋 전까지 해마다 이어진다.
function resetYears(){
  return Object.keys(data.depResets||{}).map(Number)
    .filter(y=>isObject(data.depResets[y]) && String(data.depResets[y].book??"")!=="")
    .sort((a,b)=>a-b);
}
function activeReset(y){
  const list=resetYears().filter(r=>r<=y);
  return list.length ? list[list.length-1] : null;
}
function poolSchedule(r){
  const reset=data.depResets[r];
  const rate=assetRates[reset?.life]||assetRates[5];
  let book=numeric(reset?.book);
  const out={};
  for(let y=r; book>0 && y<r+40; y++){
    let amount=Math.floor(book*rate);
    if(amount<1000) amount=book;
    out[y]=amount;
    book-=amount;
  }
  return out;
}
// 리셋 전 참고값: 지금 계산 방식대로라면 (y-1)년 말에 남는 잔액 합계
function bookAtStart(y){
  const r=activeReset(y-1);
  let total=0;
  if(r!==null){
    const pool=poolSchedule(r);
    total+=numeric(data.depResets[r].book)-Object.entries(pool).filter(([yr])=>+yr<y).reduce((t,[,a])=>t+a,0);
  }
  for(const {asset,y:py,m:pm} of allAssets()){
    if(py>=y || (r!==null && py<r)) continue;
    total+=numeric(asset.amount)-depreciationSchedule(asset,py,pm).filter(row=>row.year<y).reduce((t,row)=>t+row.amount,0);
  }
  return Math.max(0,total);
}
function depreciationFor(y,m){
  const items=[];
  const reset=activeReset(y);
  if(reset!==null){
    const amount=monthlyShare({start:1,amount:poolSchedule(reset)[y]||0},m);
    if(amount) items.push({name:`전년도 말 잔액 기준 감가상각 (${reset}년 1월 리셋)`,amount});
  }
  for(const {asset,index,y:py,m:pm} of allAssets()){
    if(stamp(py,pm)>stamp(y,m)) continue;
    if(reset!==null && py<reset) continue;
    const entry=depreciationSchedule(asset,py,pm).find(row=>row.year===y);
    const amount=monthlyShare(entry,m);
    if(amount) items.push({name:`${String(asset.name||"").trim()||"자산 "+(index+1)} (${py}년 ${pm}월 구입)`,amount});
  }
  return items;
}
function baseSummary(y,m){
  const sums = {sales:0,card:0,transfer:0};
  let taxedGross = 0;
  const costItems=[];
  const addCost=(type,name,amount)=>{
    if(amount) costItems.push({type,name,amount});
  };
  const payroll=payrollFor(y,m);
  const payrollCost=payrollAmounts(payroll,m);
  addCost("직원 인건비","세전 급여총합계",payrollCost.wages);
  addCost("직원 인건비","사업주 부담 보험료 추정액",payrollCost.estimate);
  let recurringTotal = 0;
  let hasManual = false;
  for (const [type,{title,label}] of Object.entries(types)){
    if(type==="vsales" && !data.vat.on) continue;
    const count=entryCount(y,m,type);
    for(let i=0;i<count;i++){
      const row=field(y,m,type,i);
      const amount=numeric(row.amount);
      if(type==="vsales") taxedGross += amount; else sums[type] += amount;
      const scheduled=type==="transfer" && recurring(y,m,i);
      if(scheduled) recurringTotal += amount;
      if(type!=="sales" && type!=="vsales") addCost(scheduled?"정기결제":title,String(row.name||"").trim()||`${label} ${i+1}`,amount);
      if(data.entries[key(y,m)]?.[type]?.[i]?.amount) hasManual = true;
    }
  }
  for(const item of depreciationFor(y,m)){
    addCost("감가상각비",item.name,item.amount);
    recurringTotal += item.amount;
  }
  assetList(y,m).forEach((asset,i)=>{
    const amount=numeric(asset?.amount);
    if(!amount) return;
    addCost("자산 구입액 차감",`${String(asset.name||"").trim()||"자산 "+(i+1)} (${assetMethods[asset.method]||"카드"} 결제분, 감가상각으로 반영)`,-amount);
    recurringTotal -= amount;
    hasManual = true;
  });
  sums.sales += supplyOf(taxedGross);
  const credit=vatCredit(y,m);
  addCost("매입세액공제",`과세 매출의 ${vatPct(credit.ratio)} (${credit.from==="jul"?"상반기":"전년도"} 신고서 비율)`,-credit.amount);
  const cost=costItems.reduce((sum,item)=>sum+item.amount,0);
  hasManual ||= Boolean(payroll.gross || payroll.net);
  return {...sums,cost,income:sums.sales-cost,recurringTotal,hasManual,costItems};
}
function annual(rows){
  const sales=rows.reduce((sum,item)=>sum+item.sales,0);
  const cost=rows.reduce((sum,item)=>sum+item.cost,0);
  return {sales,cost,income:sales-cost};
}
function taxAmount(base){
  const bands=[[14000000,6],[50000000,15],[88000000,24],[150000000,35],[300000000,38],[500000000,40],[1000000000,42],[Infinity,45]];
  let tax=0, floor=0;
  for(const [cap,percent] of bands){
    tax += Math.max(0,Math.min(base,cap)-floor)*percent;
    floor=cap;
  }
  return Math.floor(tax/100);
}
const labels={overview:"연간 현황",entry:"월별 입력",tax:"소득세 예측",members:"회원 목록",usage:"사용 현황",analysis:"소득률 분석",admins:"관리자 관리",logs:"관리 기록"};
const adminTabs=["members","usage","analysis","admins","logs"];
// 귀속연도: 2026년부터 10년 (해가 지나 2035년을 넘기면 올해까지 늘어남)
const firstYear=2026;
const lastYear=Math.max(firstYear+9,currentYear);
if(year<firstYear) year=firstYear;
for(let y=firstYear;y<=lastYear;y++){
  yearSelect.add(new Option(y+"년",y,y===year,y===year));
}
yearSelect.onchange=()=>{year=+yearSelect.value;render();};
const heading=(title,description,action="")=>`<div class="heading"><div><h1>${title}</h1><p>${description}</p></div>${action}</div>`;
function metrics(s){
  return `<div class="metrics"><div class="metric"><span>매출</span><strong>${money(s.sales)}</strong></div><div class="metric"><span>비용</span><strong>${money(s.cost)}</strong></div><div class="metric feature"><span>소득</span><strong>${money(s.income)}</strong></div><div class="metric"><span>소득률</span><strong>${rate(s.sales,s.income)}</strong></div></div>`;
}
function chart(rows){
  const high=Math.max(0,...rows.flatMap(r=>[r.sales,r.cost,r.income]));
  const low=Math.min(0,...rows.map(r=>r.income));
  const range=high-low||1;
  const columns=rows.map(row=>`<div class="group">${[row.sales,row.cost,row.income].map(value=>`<b style="height:${100*Math.abs(value)/range}%;bottom:${100*(Math.min(value,0)-low)/range}%"></b>`).join("")}</div>`).join("");
  return `<section class="panel"><div class="panelhead"><h2>월별 손익 추이</h2><div class="legend"><span><i></i>매출</span><span><i></i>비용</span><span><i></i>소득</span></div></div><div class="plot" aria-hidden="true">${columns}${high||low?"":'<div class="chartempty">월별 입력을 시작하면 손익 추이가 표시됩니다.</div>'}</div><div class="plotlabels" aria-hidden="true">${months.map(m=>`<span>${m}월</span>`).join("")}</div></section>`;
}
function summaryCells(s){
  return `<td>${money(s.sales)}</td><td>${money(s.cost)}</td><td class="${s.income<0?"negative":""}">${money(s.income)}</td><td>${rate(s.sales,s.income)}</td>`;
}
function overview(){
  const {rows}=yearLedger(year);
  const total=annual(rows);
  return heading(year+"년 연간 현황","월별 매출과 비용으로 병·의원의 손익을 확인하세요.",'<button class="primary" data-tab="entry">월별 입력</button>')+
    prepNote()+metrics(total)+chart(rows)+`<section class="panel"><div class="panelhead"><div><h2>월별 손익 내역</h2><p class="hint">입력 금액과 해당 월의 정기결제·직원 인건비·감가상각비를 합산합니다. 감가상각 자산을 산 달에는 카드·이체에 들어 있는 구입금액을 뺍니다.</p></div><button class="soft" data-tab="tax">소득세 예측</button></div>
    <div class="scroll"><table><thead><tr><th scope="col">월</th><th scope="col">매출</th><th scope="col">비용</th><th scope="col">소득</th><th scope="col">소득률</th><th scope="col">비용 내역</th></tr></thead><tbody>${rows.map((row,i)=>`<tr><td><button class="linkbtn" data-month="${i+1}">${i+1}월</button>${row.preOpening?'<span class="prepbadge">개업 전</span>':""}</td>${summaryCells(row)}<td><button class="soft" data-cost-detail="${i+1}" aria-label="${i+1}월 비용 상세보기">상세보기</button></td></tr>`).join("")}</tbody><tfoot><tr><td>연간 합계</td>${summaryCells(total)}<td></td></tr></tfoot></table></div></section><dialog id="costDetails" class="cost-details" aria-labelledby="costDetailsTitle"></dialog>`;
}
function costDetailContent(y,m,row){
  const body=row.costItems.length
    ? `<div class="scroll"><table><thead><tr><th scope="col">구분</th><th scope="col">항목</th><th scope="col">금액</th></tr></thead>
    <tbody>${row.costItems.map(item=>`<tr><td>${item.type}</td><td>${safe(item.name)}</td><td>${money(item.amount)}</td></tr>`).join("")}</tbody>
    <tfoot><tr><th scope="row" colspan="2">반영 비용 합계</th><td>${money(row.cost)}</td></tr></tfoot></table></div>`
    : '<p class="hint">이 달에 반영된 비용이 없습니다.</p>';
  return `<div class="panelhead"><h2 id="costDetailsTitle">${y}년 ${m}월 비용 상세</h2><form method="dialog"><button class="soft" autofocus>닫기</button></form></div>${body}`;
}
function showCostDetails(m){
  const dialog=view.querySelector("#costDetails");
  dialog.innerHTML=costDetailContent(year,m,yearLedger(year).rows[m-1]);
  dialog.showModal();
}
// 계좌이체는 정기결제 행을 위로 모아 보여 준다. 저장 위치(slot)는 그대로 두고 화면 순서만 바꾼다.
function slotOrder(type,count){
  const slots=Array.from({length:count},(_,i)=>i);
  if(type!=="transfer") return slots;
  const scheduled=slots.filter(i=>recurring(year,month,i));
  return [...scheduled,...slots.filter(i=>!scheduled.includes(i))];
}
function entryPanel(type){
  const schema=types[type];
  const count=entryCount(year,month,type);
  const notice={card:"사대보험료 카드결제 되었다면 총결제금액을 빼주세요.",transfer:"사대보험료는 입력하지 마세요. 감가상각에 등록한 비용(기기나 가구 등 자산 구입비용)도 계좌이체로 출금했다면 입력해 주세요."}[type];
  return `<section class="panel ${type==="transfer"?"wide":""}">
    <div class="panelhead"><div><div class="entry-panel-title"><h3>${schema.title}</h3>${notice?`<span class="entry-notice">${notice}</span>`:""}</div>
    ${type==="transfer"?'<p class="hint">정기결제는 입력한 항목과 금액을 이후 달과 다음 해에 이어서 반영합니다. 해지한 달까지 반영됩니다. 삭제는 선택한 달의 행만 비웁니다.</p><p class="hint">노란우산공제 납입액은 계좌이체 비용에 입력하지 마세요. 소득세 예측 → 노란우산공제 → 연간 부금 납입액에 해당 연도 총 납입액을 입력하세요.</p>':""}</div>
    <button class="soft add-entry" data-add-entry="${type}" aria-label="${schema.title} 칸 추가">+</button></div>
    ${entryRows(type)}</section>`;
}
function entryRows(type){
  const schema=types[type], count=entryCount(year,month,type);
  return `${slotOrder(type,count).map((i,pos,order)=>{
    const row=field(year,month,type,i);
    const rule=type==="transfer" && recurring(year,month,i);
    const ending=rule && rule.end===stamp(year,month);
    const groupEnd=rule && order[pos+1]!=null && !recurring(year,month,order[pos+1]);
    return `<div class="entryrow ${type}${rule?" recurring":""}${groupEnd?" recurring-last":""}" data-type="${type}" data-slot="${i}">
    <input aria-label="${schema.label} ${i+1}" placeholder="${schema.label} ${i+1}" value="${safe(row.name)}" maxlength="80" data-field="name">
    <input aria-label="${schema.label} ${i+1} 금액" inputmode="numeric" placeholder="0원" value="${fmt(row.amount)}" data-field="amount">
    ${type==="transfer"?`<div class="rec">${rule?`<small>${ending?"이달 종료":"정기결제"}</small>`:""}<button class="soft" data-rec="${i}" ${ending?"disabled":""} aria-label="${i+1}번 정기결제 ${rule?"해지":"시작"}">${rule?"해지":"정기결제 시작"}</button><button class="soft delete-row" data-delete-row="transfer" data-slot-index="${i}" aria-label="${i+1}번 계좌이체 행 삭제" ${!row.name&&!row.amount?"disabled":""}>삭제</button></div>`:`<button class="soft delete-row" data-delete-row="${type}" data-slot-index="${i}" aria-label="${schema.label} ${i+1} 삭제" ${!row.name&&!row.amount?"disabled":""}>삭제</button>`}</div>`;
  }).join("")}`;
}
// ---------- 부가세 과세매출 · 매입세액공제 ----------
// 소득 계산은 부가세를 뺀 금액 기준. 공제받는 매입세액은 비용에서 빼고, 부가세 납부액은 따로 빼지 않음
function supplyOf(gross){ return Math.round(gross/1.1); }          // 부가세 포함 금액 → 공급가액
function half(m){ return m<7?"h1":"h2"; }
const vatBlank={janSales:"",janCredit:"",julSales:"",julCredit:""};
function vatYear(y){ return data.vat[y] ??= {...vatBlank}; }
// 신고서 두 숫자로 구한 비율(%). 매출이 비었거나 0이면, 또는 공제액 칸이 비었으면 null
function filedRatio(y,when){
  const s=data.vat[y]||{}, sales=numeric(s[when+"Sales"]), credit=String(s[when+"Credit"]??"");
  return sales && credit!=="" ? 100*numeric(credit)/sales : null;
}
// 신규개업이라 전년도 신고서가 없음 (1월 숫자만 쓰지 않고, 상반기에 개업했으면 7월 신고서는 그대로 씀)
function noFiling(y){ return Boolean(data.vat[y]?.noFiling); }
// 7월에 넣은 상반기 신고서가 있으면 그 비율을 1년 전체에, 없으면 1월에 넣은 전년도 비율을 적용
function vatRatio(y){
  const jul=filedRatio(y,"jul"), jan=noFiling(y)?null:filedRatio(y,"jan");
  return jul!==null?{from:"jul",ratio:jul}:jan!==null?{from:"jan",ratio:jan}:{from:"none",ratio:0};
}
const vatPct=n=>`${+n.toFixed(2)}%`;
function taxedGrossOf(y,m){
  let sum=0;
  for(let i=0;i<entryCount(y,m,"vsales");i++) sum+=numeric(field(y,m,"vsales",i).amount);
  return sum;
}
function vatCredit(y,m){
  const r=data.vat.on?vatRatio(y):{from:"none",ratio:0};
  return {...r,amount:Math.round(supplyOf(taxedGrossOf(y,m))*r.ratio/100)};
}
function vatSumText(){
  const gross=taxedGrossOf(year,month), supply=supplyOf(gross);
  return gross?`부가세 포함 ${money(gross)} → 매출에는 부가세 ${money(gross-supply)}을 뺀 <b>${money(supply)}</b>이 반영돼요.`:"부가세를 포함해서 적으시면, 부가세는 자동으로 빼고 매출에 반영해요.";
}
function vatResult(){
  const now=vatRatio(year), jan=noFiling(year)?null:filedRatio(year,"jan");
  if(now.from==="none" && noFiling(year)) return `<div class="vatnotice" role="status"><b>매입세액공제 없이 계산하고 있어요. 실제와 금액 차이가 좀 날 수 있어요.</b><p>공제받을 부가세를 빼지 못해 비용은 실제보다 크게, 소득과 예상 세금은 실제보다 적게 나와요.</p><p>상반기에 개업하셨다면 7월 부가세 신고 뒤 7월 화면에 신고서 숫자를 적어 주세요. 1년 전체가 다시 계산돼요.</p></div>`;
  if(now.from==="none") return `<p class="vatwarn">매입세액공제 미반영 · 신고서 숫자가 없어 공제를 빼지 못했어요. 비용이 실제보다 조금 크게 계산돼요.</p>`;
  const cell=(h,name)=>{
    const list=months.filter(m=>half(m)===h);
    const at=r=>list.reduce((s,m)=>s+Math.round(supplyOf(taxedGrossOf(year,m))*r/100),0);
    const was=now.from==="jul" && jan!==null && at(jan)!==at(now.ratio)?`1월 비율로는 ${money(at(jan))}`:`비율 ${vatPct(now.ratio)} 적용`;
    return `<div><span>${name}</span><strong>${money(at(now.ratio))}</strong><em>${was}</em></div>`;
  };
  const source=now.from==="jul"?`${year}년 상반기 신고서`:`${year-1}년 신고서`;
  const c=vatCredit(year,month);
  let notice="";
  if(now.from==="jul" && month===7){
    // 7월 숫자를 잠시 빼고 계산해 바뀌기 전 연말 예상과 비교
    const set=data.vat[year], after=yearLedger(year).projection.income;
    data.vat[year]={...set,julSales:"",julCredit:""};
    const before=yearLedger(year).projection.income;
    data.vat[year]=set;
    notice=`<p class="vatnotice" role="status"><b>상반기 신고 내용으로 다시 계산했어요.</b>${before!==after?` 연말 예상 사업소득이 ${money(before)}에서 ${money(after)}으로 바뀌었어요.`:""}</p>`;
  }
  return `${notice}<p class="vatnow">지금 적용 중인 비율 <b>${vatPct(now.ratio)}</b> <span>${source} 기준 · 1~12월 모두 적용</span></p>
    <p class="hint">반기별 공제액 (지금까지 입력한 과세 매출 기준)</p><div class="vathalves">${cell("h1","상반기 (1~6월)")}${cell("h2","하반기 (7~12월)")}</div>
    ${now.ratio>10?'<p class="vatwarn">비율이 10%를 넘어요. 낼 부가세보다 공제가 더 많다는 뜻이니 숫자를 확인해 주세요.</p>':""}
    ${c.amount?`<p class="hint">${month}월 비용에서 <b>${money(c.amount)}</b>을 뺐어요.</p>`:""}`;
}
function vatCalc(when){
  const r=filedRatio(year,when);
  return r===null?"두 숫자를 넣으면 비율을 구해 드려요.":`공제 비율 <b>${vatPct(r)}</b>`;
}
// 1월에는 전년도 신고서, 7월에는 상반기 신고서를 받고, 나머지 달은 적용 중인 비율만 보여 줌
function vatInputs(){
  const newClinic=month===1 || noFiling(year) || vatRatio(year).from==="none"
    ? `<label class="checkline vatnew"><input type="checkbox" data-vat="noFiling" ${noFiling(year)?"checked":""}>신규개업이라 부가세 신고서가 없어요</label>` : "";
  if(month===1 && noFiling(year)) return newClinic;
  if(month!==1 && month!==7) return `${newClinic}<p class="hint">비율은 1월 화면(전년도 신고서)과 7월 화면(상반기 신고서)에서 입력해요. <button class="linkbtn" data-month="1">1월로 가기</button><button class="linkbtn" data-month="7">7월로 가기</button></p>`;
  const when=month===1?"jan":"jul", set=data.vat[year]||vatBlank;
  const box=(id,label,small)=>`<label><span class="lab">${label}</span><span class="unit"><input inputmode="numeric" data-vat="${when+id}" placeholder="0" value="${fmt(set[when+id]??"")}"><i>원</i></span><small>${small}</small></label>`;
  const intro=month===1
    ? `<b>${year-1}년 부가세 신고서</b>를 보고 적으면 ${year}년 비율을 구해 1년 전체에 적용해요. 모르시면 비워두세요.`
    : `<b>${year}년 상반기 부가세 신고서</b>(7월 신고)를 보고 적으면 하반기에 새 비율을 적용하고, 상반기도 자동으로 바꿔요. 신고 전이면 비워두세요.`;
  const span=month===1?`${year-1}년 상반기와 하반기 합계`:`${year}년 1~6월 합계`;
  return `${newClinic}<p class="vatintro">${intro}</p><div class="vatfields">
      ${box("Sales","과세 매출",`${span}, 부가세를 뺀 공급가액`)}
      ${box("Credit","공제받은 매입세액",`${span}. 큰 장비를 사며 낸 부가세는 빼고 적어 주세요.`)}
    </div><p class="vatcalc" id="vatCalc" aria-live="polite">${vatCalc(when)}</p>`;
}
function refreshVat(){
  const a=view.querySelector("#vatSum"), b=view.querySelector("#vatResult");
  if(a) a.innerHTML=vatSumText();
  if(b) b.innerHTML=vatResult();
  const c=view.querySelector("#vatCalc");
  if(c) c.innerHTML=vatCalc(month===1?"jan":"jul");
}
function salesPanel(){
  const on=Boolean(data.vat.on);
  const add=(type,label)=>`<button class="soft add-entry" data-add-entry="${type}" aria-label="${label} 칸 추가">+</button>`;
  const hidden=!on && months.some(m=>taxedGrossOf(year,m));
  const check=`<div class="highearner vatcheck"><label class="checkline"><input type="checkbox" data-vat="on" ${on?"checked":""}>부가세 과세매출(미용시술이나 진료 외 매출)이 있어요</label>${hidden?'<p class="hint">체크를 풀면 과세 매출은 계산에서 빠져요. 적어 둔 내용은 남아 있어서 다시 체크하면 돌아와요.</p>':""}</div>`;
  if(!on) return `<section class="panel"><div class="panelhead"><h3>매출</h3>${add("sales","매출")}</div>${check}${entryRows("sales")}</section>`;
  return `<section class="panel"><div class="panelhead"><h3>매출</h3></div>${check}
    <div class="vatcols">
      <div class="vatgroup taxed"><div class="panelhead"><div><h4>과세 매출 <span>부가세 포함 금액</span></h4><p class="hint">미용 시술, 제품 판매처럼 부가세가 붙는 매출</p></div>${add("vsales","과세 매출")}</div>${entryRows("vsales")}<p class="vatsum" id="vatSum" aria-live="polite">${vatSumText()}</p></div>
      <div class="vatgroup"><div class="panelhead"><div><h4>면세 매출</h4><p class="hint">보험 진료, 부가세가 붙지 않는 비급여 진료</p></div>${add("sales","면세 매출")}</div>${entryRows("sales")}</div>
    </div>
    <div class="vatdeduct"><h4>매입세액공제</h4><p class="hint">비용은 지금처럼 결제한 금액 그대로 적으세요. 공제받는 부가세만큼 비용에서 자동으로 빼요.</p>
      ${vatInputs()}
      <div id="vatResult" aria-live="polite">${vatResult()}</div>
    </div></section>`;
}
function assetPlan(asset){
  const amount=numeric(asset.amount);
  if(!amount) return "";
  const schedule=depreciationSchedule(asset,year,month);
  const first=schedule[0];
  const months=13-month;
  return `올해 감가상각비 ${money(first?.amount??0)} (${month}월~12월 ${months}개월, 매월 약 ${money(Math.floor((first?.amount??0)/months))}) · ${schedule.length}개 연도에 나눠 반영 · 이번 달 ${assetMethods[asset.method]||"카드"} 비용에서 ${money(amount)} 차감`;
}
function assetSummary(){
  const items=depreciationFor(year,month);
  const total=items.reduce((sum,item)=>sum+item.amount,0);
  return items.length
    ? `<strong>${month}월 감가상각비 반영 ${money(total)}</strong><ul>${items.map(item=>`<li>${safe(item.name)} <span>${money(item.amount)}</span></li>`).join("")}</ul>`
    : `<span>${month}월에 반영되는 감가상각비가 없습니다.</span>`;
}
function resetBox(){
  const r=activeReset(year);
  if(month!==1){
    return r!==null ? `<p class="hint resetnote">${r}년 1월에 리셋한 잔액 기준으로 감가상각 중입니다. 리셋은 ${r}년 1월 화면에서 바꾸거나 취소할 수 있습니다.</p>` : "";
  }
  const current=data.depResets[year];
  const lifeSelect=value=>`<select data-reset-field="life" aria-label="상각률">${[4,5,6].map(n=>`<option value="${n}" ${String(value??5)===String(n)?"selected":""}>내용연수 ${n}년 (상각률 ${(assetRates[n]*100).toFixed(1)}%)</option>`).join("")}</select>`;
  if(current && String(current.book??"")!==""){
    const amount=poolSchedule(year)[year]||0;
    return `<div class="resetbox active"><div class="resethead"><strong>${year}년 감가상각 리셋 적용 중</strong><button class="soft delete-row" data-cancel-reset>리셋 취소</button></div>
      <div class="resetfields"><label>${year-1}년 말 감가상각 잔액<input data-reset-field="book" inputmode="numeric" value="${fmt(current.book)}"></label><label>상각률${lifeSelect(current.life)}</label></div>
      <p class="hint asset-plan" id="resetPlan">${resetPlanText(year)}</p>
      <p class="resetguide">전년도에 감가상각비를 전액 경비처리 하지 않은 원장님들은 연말 감가상각잔액을 담당자에게 확인하여 입력하고 리셋하시면 됩니다. 담당자가 직접 입력해 드릴 수도 있습니다.</p>${depRequestButton()}
      <p class="resetguide confirmnote">감가상각 잔액은 종합소득세 신고(5~6월) 이후에 확정되므로, 전년도 감가상각 사용 금액이 입력되면 올해 결과 값도 달라지게 됩니다.</p>
      <p class="hint">${year}년 이전에 산 자산의 자동 감가상각 대신 이 잔액으로 계산합니다. ${year}년에 새로 산 자산은 따로 상각됩니다. 다음 해에도 남은 잔액으로 이어지며, 다음 해 1월에 다시 리셋할 수 있습니다.</p></div>`;
  }
  const suggested=bookAtStart(year);
  return `<div class="resetbox"><strong>감가상각 리셋</strong>
    <p class="hint">전년도에 감가상각을 한도까지 하지 않았다면 자동 계산된 금액이 실제와 맞지 않습니다. <b>${year-1}년 말 감가상각 잔액</b>(미상각잔액 합계)을 넣고 리셋하면, ${year}년 이전에 산 자산의 자동 감가상각을 끄고 이 잔액에 상각률을 곱한 <b>최대 한도액</b>으로 1월부터 다시 상각합니다.</p>
    <p class="resetguide">전년도에 감가상각비를 전액 경비처리 하지 않은 원장님들은 연말 감가상각잔액을 담당자에게 확인하여 입력하고 리셋하시면 됩니다.${year===CARRY_YEAR?"<br>택스차트를 처음 쓰시는 2026년에는 2025년 이전에 산 자산(장비·가구·인테리어 등)의 2025년 말 감가상각잔액을 담당자에게 확인하여 입력하고 리셋하세요.":""} 담당자가 직접 입력해 드릴 수도 있습니다.</p>${depRequestButton()}
    <p class="resetguide confirmnote">감가상각 잔액은 종합소득세 신고(5~6월) 이후에 확정되므로, 전년도 감가상각 사용 금액이 입력되면 올해 결과 값도 달라지게 됩니다.</p>
    <div class="resetfields"><label>${year-1}년 말 감가상각 잔액<input id="resetBook" inputmode="numeric" placeholder="0원"></label><label>상각률${lifeSelect(5)}</label><button class="primary" data-apply-reset>리셋하고 다시 계산</button></div>
    <p class="hint">참고: 지금 자동 계산 기준 ${year-1}년 말 잔액은 <b>${money(suggested)}</b>입니다. ${suggested?'<button class="linkbtn" data-fill-reset>이 금액 넣기</button>':""}</p></div>`;
}
function resetPlanText(y){
  const amount=poolSchedule(y)[y]||0;
  return `${y}년 감가상각비 ${money(amount)} (1~12월 매월 약 ${money(Math.floor(amount/12))}) · ${y}년 말 잔액 ${money(numeric(data.depResets[y]?.book)-amount)}`;
}
// 자산을 사지 않은 달은 입력칸을 접어 둔다. 체크박스로 연 달만 기억(저장하지 않음).
const assetOpen=new Set();
function assetPanel(){
  const saved=assetList(year,month);
  const shown=saved.length?saved:[newAsset()];
  const open=saved.length>0 || assetOpen.has(key(year,month));
  return `<section class="panel wide assets">
    <div class="panelhead"><div><div class="entry-panel-title"><h3>감가상각 자산 구입비용</h3><span class="entry-notice asset-notice">가구나 기기 등 당해연도 비용처리 하지 않고 계속 두고 쓰는 물품 구입비용</span></div>
    <div class="highearner"><label class="checkline"><input type="checkbox" data-asset-open ${open?"checked":""}>이번달에 가구나 기기 등 50만원 이상의 물건을 구매하셨다면 체크해주세요</label></div>
    <div class="assetfields" ${open?"":"hidden"}>
    <p class="hint">진료 장비·의료기기, 진료 의자·가구, 컴퓨터처럼 여러 해 동안 쓰는 물품은 산 해에 한꺼번에 비용으로 처리하지 않고, 쓰는 기간(내용연수)에 나눠 비용으로 반영합니다. 이것을 감가상각이라고 합니다.</p>
    <p class="hint">세법의 기본 방식인 <b>정률법</b>으로 계산합니다. 구입한 해에는 구입한 달부터 12월까지 개월 수만큼만(월할) 상각하고, 다음 해부터는 남은 금액에 상각률을 곱합니다. 내용연수 5년이면 해마다 남은 금액의 45.1%가 비용이 됩니다.</p>
    <p class="hint">구입금액은 카드 비용 또는 계좌이체 비용에도 그대로 입력해 두세요. 구입한 달 비용에서 같은 금액을 빼서 중복을 없애고, 감가상각비로 나눠 반영합니다.</p>
    <p class="hint">기구·비품·의료기기는 기준내용연수 5년이며 4~6년 중 선택해 신고할 수 있습니다. 거래 단위별 100만 원 이하의 소액 자산은 산 해에 바로 비용처리할 수 있어 여기에 입력하지 않아도 됩니다. 정확한 처리는 세무 대리인과 확인하세요.</p>${data.vat.on?`<p class="hint"><b>미용진료기기를 구입하셨다면 부가세를 뺀 공급가액만 적어주세요.</b> 카드·계좌이체 비용에 적은 이 기기 금액도 똑같이 공급가액으로 맞춰 주세요.</p>`:""}</div></div>
    <button class="soft add-entry" data-add-asset aria-label="감가상각 자산 추가" ${open?"":"hidden"}>+</button></div>
    <div class="assetfields" ${open?"":"hidden"}>
    ${shown.map((asset,i)=>`<div class="assetrow" data-asset="${i}">
      <input aria-label="자산 ${i+1} 이름" placeholder="자산명 (예: 진료 의자)" maxlength="80" value="${safe(asset.name??"")}" data-asset-field="name">
      <div class="asset-amount"><input aria-label="자산 ${i+1} 구입금액" aria-describedby="assetAmountNote${i}" inputmode="numeric" placeholder="구입금액 0원" value="${fmt(asset.amount??"")}" data-asset-field="amount"><p class="asset-amount-note" id="assetAmountNote${i}">기존에 카드나 이체로 입력한 금액을 차감하지 마세요. 자동으로 차감됩니다.</p></div>
      <select aria-label="자산 ${i+1} 결제수단" data-asset-field="method">${Object.entries(assetMethods).map(([v,t])=>`<option value="${v}" ${asset.method===v?"selected":""}>${t}</option>`).join("")}</select>
      <select aria-label="자산 ${i+1} 내용연수" data-asset-field="life">${[4,5,6].map(n=>`<option value="${n}" ${String(asset.life??5)===String(n)?"selected":""}>내용연수 ${n}년</option>`).join("")}</select>
      <button class="soft delete-row" data-remove-asset="${i}" aria-label="자산 ${i+1} 삭제" ${saved.length?"":"disabled"}>삭제</button>
      <p class="hint asset-plan" aria-live="polite">${assetPlan(asset)}</p>
    </div>`).join("")}
    </div>
    <div class="asset-summary" id="assetSummary" aria-live="polite">${assetSummary()}</div>
    <div id="resetArea">${resetBox()}</div>
    ${month!==1?`<p class="hint">${year===CARRY_YEAR?"2025년 이전에 산 자산이나 ":""}전년도 이전에 산 자산의 잔액은 <b>1월</b> 화면의 <b>감가상각 리셋</b>에서 입력합니다.</p>`:""}
  </section>`;
}
function entry(){
  const ledger=yearLedger(year);
  return heading(year+"년 "+month+"월 입력","항목명과 금액을 원 단위로 입력하세요. 키보드 방향키(↑↓←→)로 입력칸을 옮겨 다닐 수 있습니다.")+jointNote()+prepNote(month)+
    `<div class="monthlist" aria-label="입력할 월">${months.map(m=>`<button data-month="${m}" aria-pressed="${m===month}" class="${beforeOpening(year,m)?"prep":""}" ${beforeOpening(year,m)?'title="개업 전 준비기간"':""}>${m}월</button>`).join("")}</div><div id="monthMetrics">${metrics(ledger.rows[month-1])}</div>
    <section class="entry-section" aria-labelledby="salesHeading">
      <h2 id="salesHeading">매출 영역</h2>
      ${salesPanel()}
    </section>
    <section class="entry-section cost-section" aria-labelledby="costHeading">
      <h2 id="costHeading">비용 영역</h2>
      ${payrollPanel(ledger)}
      ${entryPanel("card")}
      ${entryPanel("transfer")}
      ${assetPanel()}
    </section>`;
}
function taxSettings(){
  return taxRoot()[year] || {};
}
function forecast(rows,settings,taxYear,openIdx=0){
  const latest=Math.min(12,taxYear===currentYear?currentMonth:taxYear<currentYear?12:0);
  const auto=rows.reduce((cut,row,i)=>row.hasManual && i<latest ? i+1 : cut,0);
  const cutoff=settings.cutoff==null?auto:+settings.cutoff;
  const actual=rows.slice(0,cutoff);
  const baseline=actual.filter((row,i)=>row.hasManual && i>=openIdx);
  const optionalAverage=key=>baseline.length?baseline.reduce((sum,row)=>sum+key(row),0)/baseline.length:0;
  const estimate=rows.map((row,i)=>{
    if(i<openIdx || i<cutoff || row.hasManual || settings.mode==="entered") return row;
    return {sales:Math.round(optionalAverage(r=>r.sales)),cost:Math.round(optionalAverage(r=>r.cost-r.recurringTotal))+row.recurringTotal};
  });
  return {cutoff,baseline:baseline.length,...annual(estimate)};
}
function extraItems(settings, type){
  if(settings[type+"Items"]) return settings[type+"Items"];
  return settings[type] ? [{name:type==="deduction"?"기존 추가 소득공제":"기존 국세 세액공제·감면",amount:settings[type]}] : [];
}
function itemTotal(settings,type){
  return extraItems(settings,type).reduce((total,item)=>total+numeric(item.amount),0);
}
function umbrellaDeduction(businessIncome,contribution,taxYear){
  if(taxYear<2017) return {limit:0,applied:0};
  let limit=2000000;
  if(businessIncome<=40000000) limit=taxYear>=2025?6000000:5000000;
  else if(taxYear>=2025 && businessIncome<=60000000) limit=5000000;
  else if(businessIncome<=100000000) limit=taxYear>=2025?4000000:3000000;
  return {limit,applied:Math.floor(Math.max(0,Math.min(businessIncome,contribution,limit)))};
}
function extraFields(settings,type,title){
  const items=extraItems(settings,type);
  return `<fieldset class="taxitems"><legend>${title}</legend><div class="taxitemlist">
    ${items.map((item,index)=>`<div class="taxitem" data-item-type="${type}" data-item-index="${index}">
      <input aria-label="${title} ${index+1} 항목명" placeholder="항목명" maxlength="80" value="${safe(item.name)}" data-item-field="name">
      <input aria-label="${title} ${index+1} 적용액" placeholder="적용액 (원)" inputmode="numeric" value="${fmt(item.amount)}" data-item-field="amount">
      <button class="soft" data-remove-item="${type}" data-index="${index}" aria-label="${title} ${index+1} 삭제">삭제</button>
    </div>`).join("")}</div>
    <button class="soft" data-add-item="${type}" aria-label="${title} 항목 추가">+ 항목 추가</button>
    </fieldset>`;
}
function taxOutput(){
  const settings=taxSettings();
  const {projection:result,ownerPension}=yearLedger(year);
  const totalIncome=result.income;
  const myShare=joint?shareOf(joint.myShare):1;
  const businessIncome=Math.round(totalIncome*myShare);
  const incomeBeforeLoss=businessIncome+numeric(settings.other);
  // 이월결손금은 소득공제 전에 종합소득금액에서 먼저 뺌 (노란우산 한도는 결손금 차감 전 사업소득 기준)
  const lossInput=numeric(settings.loss);
  const lossApplied=Math.min(lossInput,Math.max(0,incomeBeforeLoss));
  const adjusted=incomeBeforeLoss-lossApplied;
  const umbrella=umbrellaDeduction(businessIncome,numeric(settings.umbrella),year);
  const extraDeduction=itemTotal(settings,"deduction");
  const credit=itemTotal(settings,"credit");
  const otherDeductions=1500000+extraDeduction+umbrella.applied;
  const pensionDeduction=Math.min(ownerPension,Math.max(0,adjusted-otherDeductions));
  const deductions=otherDeductions+pensionDeduction;
  const base=Math.max(0,adjusted-deductions);
  const gross=taxAmount(base);
  const national=Math.max(0,gross-credit);
  const local=Math.floor(gross/10);
  const additional=national+local-numeric(settings.paid);
  // 예상 세후소득 = 내 소득 (이월결손금은 실제로 나간 돈이 아니므로 빼지 않음) − 종합소득세 − 지방소득세 − 원장 본인 국민연금 1년 납입 추정액
  // 원장 건강보험·장기요양은 이미 비용에 들어 있어 다시 빼지 않음. 국민연금은 소득공제 한도와 상관없이 낸 돈 전부를 뺌
  const afterTax=incomeBeforeLoss-national-local-ownerPension;
  const incomeLabel=(joint?"내 몫 사업소득":"사업소득")+(numeric(settings.other)?" + 다른 종합소득":"");
  const line=(label,value,cls="")=>`<div class="${cls}"><span>${label}</span><strong>${value}</strong></div>`;
  return `<div class="aftertax"><h2>예상 세후소득</h2><strong>${money(afterTax)}</strong><p>${incomeLabel} ${money(incomeBeforeLoss)} − 예상 세액 ${money(national+local)}${ownerPension?` − 국민연금 ${money(ownerPension)}`:""}</p><p>세금과 원장님 본인 국민연금(추정)을 뺀 금액입니다. 건강보험료는 비용에 이미 들어 있습니다.</p></div>
    <h2>연말 예상 세액</h2>
    <div class="forecast taxred">예상 종합소득세와 지방소득세 합계<strong>${money(national+local)}</strong></div>
    <section class="tax-result-group"><h3>예상 소득</h3><div class="result">
      ${line("연간 매출",money(result.sales))}
      ${line("연간 비용",money(result.cost))}
      ${line(joint?"공동사업 전체 사업소득":"사업소득",money(totalIncome))}
      ${line("사업 소득률",rate(result.sales,totalIncome),"taxred")}
      ${joint?line(`내 몫 사업소득 (손익분배비율 ${Number(joint.myShare)}%)`,money(businessIncome),"total"):""}
      ${numeric(settings.other)?line("다른 종합소득금액",money(numeric(settings.other))):""}
      ${lossInput?line("이월결손금 공제",money(lossApplied)):""}
      ${lossInput?line("종합소득금액 (결손금 차감 후)",money(adjusted),"total"):""}
      ${lossInput>lossApplied?line("다음 해로 넘어갈 이월결손금",money(lossInput-lossApplied)):""}
    </div></section>
    <section class="tax-result-group"><h3>소득공제</h3><div class="result">
      ${year>=2017?line("노란우산 적용 소득공제",money(umbrella.applied)):""}
      ${line("원장 국민연금 소득공제 (추정)",money(pensionDeduction))}
      ${extraItems(settings,"deduction").filter(item=>numeric(item.amount)).map(item=>line(safe(String(item.name||"").trim()||"추가 소득공제"),money(numeric(item.amount)))).join("")}
      ${line("소득공제 합계",money(deductions),"total")}
    </div></section>
    <section class="tax-result-group"><h3>세액 계산</h3><div class="result">
      ${line("예상 과세표준",money(base))}
      ${line("국세 세액공제·감면 반영액",money(Math.min(gross,credit)))}
      ${line("예상 종합소득세",money(national))}
      ${line("예상 지방소득세",money(local))}
      ${numeric(settings.paid)?line("기납부세액",money(numeric(settings.paid))):""}
      ${line(additional<0?"예상 초과 납부액":"예상 납부액 (기납부세액 차감 후)",money(Math.abs(additional)),"total")}
    </div></section>
    <p class="hint">${settings.mode==="entered"?"입력된 월별 금액, 정기결제, 감가상각비 및 원장 보험료 추정액을 반영했습니다.":`실적 기준 ${result.cutoff?result.cutoff+"월":"미설정"} · 평균 산정에 사용한 입력 월 ${result.baseline}개`}</p>`;
}
// ---------- 동료 원장님께 알려주기 (보상 없음, 숫자는 절대 담지 않음) ----------
const SHARE_TEXT = "원장님, 택스차트 한번 써보세요. 매달 매출·비용만 적으면 연말 세금과 예상 세후소득(세금을 떼고 실제로 남는 돈)을 미리 보여줘요.";
const SHARE_URL = "https://taxchart.kr";
const SHARE_HIDE_KEY = "taxchart-share-hidden";
function shareHidden(){ try { return localStorage.getItem(SHARE_HIDE_KEY) === "1"; } catch { return false; } }
function shareCard(){
  if(adminRole || viewingMember || shareHidden()) return "";
  let months = 0;
  try { months = yearLedger(year).rows.filter(r=>r.hasManual).length; } catch {}
  if(months < 2) return "";
  return `<section class="sharecard" id="shareCard"><span class="shareicon">${SHARE_ICON}</span><div class="sharecopy"><strong>택스차트가 도움이 되셨나요?</strong><p>주변 동료 원장님께도 알려 주세요. 링크만 전달돼요.</p></div>
    <div class="sharebtns"><button class="primary" type="button" data-share>동료 원장님께 알려주기</button><button class="linkbtn" type="button" data-share-hide>닫기 (다시 보지 않기)</button></div></section>`;
}
const SHARE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>`;
function shareDialogHtml(){
  return `<form method="dialog" class="sharehead"><span class="shareicon">${SHARE_ICON}</span><div><h2 id="shareTitle">동료 원장님께 알려주기</h2><p>누르면 소개 문구와 주소가 복사되고 카카오톡이 열려요. 대화방에 붙여넣기만 하세요.</p></div><button class="shareclose" aria-label="닫기">×</button></form>
    <div class="sharepreview" aria-label="보내질 메시지 미리보기"><p class="sharebubble">${SHARE_TEXT}<br><span class="shareurl">${SHARE_URL}</span></p>
      <div class="sharelinkcard"><img src="assets/taxdoctor-logo.jpg" alt="" width="40" height="39"><div><strong>택스차트</strong><span>세후소득 시뮬레이터 · taxchart.kr</span></div></div></div>
    <div class="shareactions"><button class="kakaobtn sharekakao" type="button" data-share-send="kakao"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4C7 4 3 7.1 3 11c0 2.5 1.7 4.7 4.2 5.9l-.9 3.3c-.1.3.3.6.6.4l3.9-2.6c.4 0 .8.1 1.2.1 5 0 9-3.1 9-7S17 4 12 4z" fill="currentColor" stroke="none"/></svg>복사하고 카카오톡 열기</button>${isMobileDevice()?`<button class="soft sharesms" type="button" data-share-send="sms">문자로 보내기</button>`:""}</div>
    <p class="sharemsg" id="shareMsg" role="status"></p>
    <p class="sharenote">🔒 원장님의 장부 금액이나 개인정보는 전혀 담기지 않아요.</p>`;
}
function shareTaxchart(){
  let d = document.querySelector("#shareDialog");
  if(!d){
    d = document.createElement("dialog");
    d.id = "shareDialog"; d.className = "sharedialog"; d.setAttribute("aria-labelledby","shareTitle");
    document.body.append(d);
    d.addEventListener("click", shareDialogClick);
  }
  d.innerHTML = shareDialogHtml();
  if(!d.open) d.showModal();
}
function isMobileDevice(){ return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)); }
function shareNotice(msg, text, ok=true){ msg.textContent = text; msg.className = ok ? "sharemsg ok" : "sharemsg warn"; }
async function shareDialogClick(event){
  const d = event.currentTarget;
  if(event.target === d){ d.close(); return; } // 바깥(배경) 클릭 시 닫기
  const button = event.target.closest("button[data-share-send]");
  if(!button) return;
  const msg = d.querySelector("#shareMsg");
  const text = `${SHARE_TEXT}\n${SHARE_URL}`;
  // 1) 항상 먼저 복사 (버튼을 누른 순간에 해야 브라우저가 허용함)
  let copied = Promise.resolve(false);
  try { copied = navigator.clipboard.writeText(text).then(()=>true,()=>false); } catch {}
  if(button.dataset.shareSend === "sms"){
    // 문자 앱을 문구가 채워진 상태로 연다 (iOS는 sms:&body=, 그 밖은 sms:?body=)
    const sep = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) ? "&" : "?";
    location.href = `sms:${sep}body=${encodeURIComponent(text)}`;
    if(await copied) shareNotice(msg, "✓ 소개 문구와 주소를 복사했어요. 문자 앱에 문구가 없으면 붙여넣기 해 주세요.");
    return;
  }
  // 2) 카카오톡 앱 열기. 앱이 열리면 화면이 가려지므로 그걸로 열렸는지 판단한다.
  const ok = await copied;
  if(!ok){ prompt("아래 내용을 복사해 카카오톡으로 보내 주세요.", text); }
  shareNotice(msg, "✓ 소개 문구와 주소를 복사했어요. 카카오톡에서 보낼 대화방을 열고 붙여넣기(길게 누르기 또는 Ctrl+V) 하세요.");
  let left = false;
  const onHide = () => { if(document.hidden) left = true; };
  const onBlur = () => { left = true; };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("blur", onBlur);
  location.href = "kakaotalk://launch";
  setTimeout(() => {
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("blur", onBlur);
    if(!left) shareNotice(msg, "카카오톡이 열리지 않았어요. 이 기기에 카카오톡이 없을 수 있어요. 문구는 복사됐으니 카카오톡이나 문자 대화창에 붙여넣기 해 주세요.", false);
  }, 2000);
}
// ---------- 담당자에게 감가상각 잔액 입력 요청 (문구 복사 + 카카오톡 채널) ----------
const KAKAO_CHAT_URL = "https://pf.kakao.com/_LisPT/chat";
function depRequestButton(){
  if(adminRole || viewingMember) return "";
  return `<div class="deprequest"><button type="button" class="kakaobtn small" data-dep-request><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4C7 4 3 7.1 3 11c0 2.5 1.7 4.7 4.2 5.9l-.9 3.3c-.1.3.3.6.6.4l3.9-2.6c.4 0 .8.1 1.2.1 5 0 9-3.1 9-7S17 4 12 4z" fill="currentColor" stroke="none"/></svg>담당자에게 입력 요청하기</button>
    <p class="hint" id="depRequestMsg">누르면 요청 문구가 복사되고 택스닥터 카카오톡 채널이 열립니다. 채팅창에 붙여넣고 보내 주세요.</p></div>`;
}
function depRequestText(){
  const who = myProfile?.clinic_name ? ` (${myProfile.clinic_name} ${myProfile.owner_name||""} 원장)` : "";
  return `택스차트에 전년도 감가상각 미상각 잔액 입력 부탁드립니다.${who}`;
}
function requestDepInput(){
  const text = depRequestText();
  // 팝업 차단을 피하려고 버튼을 누른 순간 바로 복사·창 열기
  let copied = Promise.resolve(false);
  try { copied = navigator.clipboard.writeText(text).then(()=>true,()=>false); } catch {}
  window.open(KAKAO_CHAT_URL, "_blank", "noopener");
  db?.rpc("request_dep_input",{for_year:year}).then(()=>{},()=>{});
  copied.then(ok=>{
    const msg = document.querySelector("#depRequestMsg");
    if(!msg) return;
    msg.classList.add("ok");
    msg.innerHTML = ok
      ? `요청이 접수되었습니다. 열린 카카오톡 채팅창에 <b>붙여넣기</b> 후 보내 주세요.<br><span class="muted">복사된 문구: ${safe(text)}</span>`
      : `요청이 접수되었습니다. 카카오톡 채팅창에 아래 문구를 보내 주세요.<br><b>${safe(text)}</b>`;
  });
}
function jointNote(){
  if(!joint) return "";
  return `<p class="jointnote"><b>공동명의 장부</b> · 내 손익분배비율 ${Number(joint.myShare)}%${joint.partnerName?` · ${safe(joint.partnerName)} 원장님 ${Number(joint.otherShare)}%`:""}</p>`;
}
const dotDate=v=>String(v||"").replace(/-/g,".");
// 개업 준비기간 안내 (월을 주면 그 달 기준, 안 주면 연도 기준)
function prepNote(m){
  const o=openingPoint();
  if(!o) return "";
  const opened=dotDate(ledgerOpened());
  const keep="원장님 명의 카드·계좌로 결제하고 계약서·영수증 등 증빙을 꼭 보관하세요.";
  if(m!==undefined){
    if(!beforeOpening(year,m)) return "";
    return year<o.y
      ? `<p class="prepnote"><b>개업 전 준비기간</b> · 개업일 ${opened}. 이 달 비용은 사업준비비용으로 ${o.y}년(개업연도) 소득세 계산에 합산됩니다. ${keep}</p>`
      : `<p class="prepnote"><b>개업 전 준비기간</b> · 개업일 ${opened}. 이 달 비용은 사업준비비용으로 ${o.y}년 비용에 그대로 반영되고, 연말 예측 평균에서는 빠집니다. ${keep}</p>`;
  }
  if(year<o.y) return `<p class="prepnote"><b>개업 전 연도</b> · 개업일 ${opened}. 이 해에 입력한 비용은 사업준비비용으로 ${o.y}년(개업연도) 소득세 계산에 합산됩니다.</p>`;
  if(year===o.y){
    const {carry}=yearLedger(year);
    const pre=o.m-1;
    if(!carry.total && !pre) return "";
    return `<p class="prepnote"><b>개업연도</b> · 개업일 ${opened}.${pre?` 1~${pre}월은 개업 전 준비기간입니다.`:""}${carry.total?` 이전 연도 사업준비비용 ${money(carry.total)}을 ${o.m}월 비용에 합산했습니다.`:""}</p>`;
  }
  return "";
}
function preYearTaxPage(){
  const o=openingPoint();
  const cost=annual(yearLedger(year).rows).cost;
  return heading(year+"년 소득세 예측","개업 전 연도입니다.")+jointNote()+
    `<section class="panel"><h2>${year}년은 개업 전 준비기간입니다</h2>
    <p class="hint">개업일(${dotDate(ledgerOpened())}) 이전에 쓴 비용 ${money(Math.max(0,cost))}은 사업준비비용으로 <b>${o.y}년</b> 소득세 예측에 합산됩니다.</p>
    <p class="hint">귀속연도를 ${o.y}년으로 바꾸면 합산된 예상 세액을 볼 수 있습니다. ${o.y}년 소득세 예측 화면에서 합산 여부를 바꿀 수 있습니다.</p></section>`;
}
function taxPage(){
  if(yearLedger(year).preYear) return preYearTaxPage();
  const s=taxSettings();
  const o=openingPoint();
  const carryField=o && o.y===year && prepCarry(year).total
    ? `<label>이전 연도 사업준비비용 (${money(prepCarry(year).total)})<select data-tax="prepCarry"><option value="">개업연도 비용에 합산</option><option value="off" ${s.prepCarry==="off"?"selected":""}>합산하지 않음</option></select></label>`
    : "";
  const input=(id,label)=>`<label>${label}<input inputmode="numeric" data-tax="${id}" placeholder="0원" value="${fmt(s[id]??"")}"></label>`;
  return heading(year+"년 소득세 예측","예상 연간 손익과 공제액으로 개인사업자 세액을 추정합니다.")+jointNote()+prepNote()+
    `<div class="taxgrid"><section class="panel"><div class="panelhead"><h2>예측 조건</h2></div><div class="taxfields">
    <p class="hint taxeasy">입력하기 어려우시면 모든 항목에 숫자를 입력하지 않아도 됩니다. 실제 금액과 예상 금액이 크게 차이 나지 않습니다.</p>
    <label>예측 방식<select data-tax="mode"><option value="average">미입력 월에 평균 적용 (연말 소득률 예상)</option><option value="entered" ${s.mode==="entered"?"selected":""}>입력한 금액으로 계산 (현재 시점에서 계산)</option></select></label>
    ${carryField}<label>실적 기준월<select data-tax="cutoff" ${s.mode==="entered"?"disabled":""}><option value="">최근 입력월 (자동)</option>${[0,...months].map(m=>`<option value="${m}" ${s.cutoff===String(m)?"selected":""}>${m?m+"월까지":"실적 없음"}</option>`).join("")}</select></label>
    <p class="hint">기준월 이후 금액을 입력한 달에는 입력값을 적용합니다. 비어 있는 달에는 입력한 실적 월의 평균 매출·변동비와 해당 월 정기결제·감가상각비를 적용합니다.</p>
    ${input("other","합산할 다른 종합소득금액")}${input("loss","이월결손금 (올해 공제할 수 있는 잔액)")}
    <p class="hint">이전 연도 사업에서 생긴 결손금 중 아직 공제받지 않은 잔액을 합계로 입력하세요. 2020년 이후 발생분은 15년, 2009~2019년 발생분은 10년 안에 공제됩니다. 소득공제보다 먼저 빼며, 추가 소득공제에 중복 입력하지 마세요.</p><fieldset class="taxitems"><legend>노란우산공제</legend>
    ${year>=2017?input("umbrella","연간 부금 납입액")+'<p class="hint">장부의 예상 병·의원 사업소득(이월결손금 차감 전)으로 한도를 정합니다. 다른 사업소득 합산, 부동산임대업 또는 종전 가입 규정이 적용되면 직접 산정한 공제액을 아래 항목으로 입력하세요.</p>':'<p class="hint">2016년 귀속분은 적용 공제액을 아래 항목에 직접 입력하세요.</p>'}</fieldset>
    <p class="hint">직접 추가하는 항목에는 공제 요건과 한도를 적용한 금액을 입력하세요. 자동 반영된 원장 국민연금은 중복 입력하지 마세요.</p>
    ${extraFields(s,"deduction","추가 소득공제")}${extraFields(s,"credit","국세 세액공제·감면")}${input("paid","기납부세액 합계 (국세·지방세)")}
    </div></section><section class="panel"><div id="taxResult" aria-live="polite">${taxOutput()}</div>
    <p class="hint">본인 기본공제 150만 원을 기본 적용합니다. 2026년 일반 누진세율을 선택한 연도에 공통 적용합니다. 지방소득세는 표준세율로 추정하며 지방세 공제·감면은 계산에 포함되지 않습니다.</p>
    <div class="sources"><a href="https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?cntntsId=7873&mi=2227" target="_blank" rel="noopener">국세청 세율</a><a href="https://www.law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1021850161" target="_blank" rel="noopener">지방세법 제92조</a><a href="https://www.law.go.kr/lsLinkCommonInfo.do?lsJoLnkSeq=1022565429" target="_blank" rel="noopener">노란우산 공제한도</a></div></section></div>${shareCard()}`;
}
function render(){
  if(adminRole && !viewingMember && !adminTabs.includes(tab)) tab="members";
  if(adminRole!=="master" && (tab==="admins" || tab==="logs")) tab="members";
  document.body.classList.toggle("viewing-member",Boolean(viewingMember));
  document.querySelector("#crumb").textContent=viewingMember?`${viewingMember.email} · ${labels[tab]}`:labels[tab];
  document.querySelectorAll("#nav button, #adminNav button").forEach(button=>{
    if(button.dataset.tab===tab) button.setAttribute("aria-current","page");
    else button.removeAttribute("aria-current");
  });
  document.body.classList.toggle("show-year",tab==="analysis");
  view.innerHTML=({overview,entry,tax:taxPage,members:membersPage,usage:usagePage,analysis:analysisPage,admins:adminsPage,logs:logsPage})[tab]();
  if(viewingMember && !adminTabs.includes(tab)){
    view.insertAdjacentHTML("afterbegin",`<div class="member-banner ${viewingMember.readOnly?"":"editing"}"><div><strong>${safe(viewingMember.email)}</strong> 회원의 가계부 · ${viewingMember.readOnly?"보기 전용":viewingMember.depOnly?"담당자 편집 (1월 화면의 <b>감가상각 리셋</b>만 바꿀 수 있고, 바로 저장됩니다)":"편집 중 (바꾼 내용이 회원 가계부에 바로 저장됩니다)"}</div><button class="soft" data-exit-member>목록으로</button></div>`);
    if(viewingMember.readOnly) lockView();
    else if(viewingMember.depOnly) lockView(true);
  }
}
// Read-only member view: every field and every editing button is disabled.
function lockView(exceptReset=false){
  const keep=el=>exceptReset && el.closest("#resetArea");
  view.querySelectorAll("input,select,textarea").forEach(el=>{ if(!keep(el)) el.disabled=true; });
  view.querySelectorAll("[data-add-entry],[data-rec],[data-delete-row],[data-add-asset],[data-remove-asset],[data-apply-reset],[data-cancel-reset],[data-fill-reset],[data-copy-payroll],[data-clear-payroll],[data-add-item],[data-remove-item]").forEach(el=>{ if(!keep(el)) el.disabled=true; });
}
// ---------- 관리자 화면 ----------
const when=value=>value?new Date(value).toLocaleString("ko-KR",{timeZone:"Asia/Seoul",year:"2-digit",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"}):"—";
const roleName={master:"마스터",viewer:"관리자"};
async function adminCall(name,args){
  const {data:result,error}=await db.rpc(name,args);
  if(error) throw error;
  return result;
}
// 서버가 한 번에 최대 1,000줄까지만 주므로, 회원이 더 많으면 나눠서 끝까지 불러온다
const ADMIN_FETCH_ROWS=1000;
async function adminCallAll(name){
  const rows=new Map();
  for(let from=0;;from+=ADMIN_FETCH_ROWS){
    const {data:part,error}=await db.rpc(name).range(from,from+ADMIN_FETCH_ROWS-1);
    if(error) throw error;
    (part||[]).forEach(x=>rows.set(x.user_id,x));
    if((part||[]).length<ADMIN_FETCH_ROWS) return [...rows.values()];
  }
}
// 회원별 동의 기록 (user_id → 기록). 불러오지 못하면 null이고, 이때는 모두 광고X로 본다
async function loadConsents(){
  try { return new Map((await adminCallAll("admin_consents")).map(c=>[c.user_id,c])); } catch { return null; }
}
async function loadAdmin(kind){
  const fn={members:"admin_list_members",analysis:"admin_all_ledgers",admins:"admin_list_admins",logs:"admin_recent_logs"}[kind];
  try {
    if(kind==="members"){
      const [members,consents]=await Promise.all([adminCallAll(fn),loadConsents()]);
      adminCache.consents=consents; adminCache.members=members;
    } else adminCache[kind]=kind==="analysis"?await adminCallAll(fn):await adminCall(fn) ?? [];
  }
  catch(error){ adminCache[kind]=[]; alert("목록을 불러오지 못했습니다. ("+error.message+")"); }
  if(tab===kind && !viewingMember) render();
}
// 개업 연차 칸 (소득률 분석): 선택한 귀속연도 기준, 개업한 해가 1년차
function openedCell(m){
  const n=tenureOf(m,year);
  const fix=adminRole==="master"&&m.clinic_name?`<button class="linkbtn small" data-set-opened="${m.user_id}">${m.opened_on?"수정":"입력"}</button>`:"";
  if(n===null) return `<span class="muted">개업일 미입력</span> ${fix}`;
  const label=String(m.opened_on)>todayIso()?"개업 예정":n<1?tenureLabel("future"):n+"년차";
  return `<strong>${label}</strong><br><span class="muted small nowrap">${safe(String(m.opened_on).replace(/-/g,"."))} 개업</span> ${fix}`;
}
let managerFilter="all";
// 회원 표시 이름: 상호 · 원장 (정보 미제출이면 이메일)
const adminNameOf=email=>(adminCache.managers||[]).find(a=>a.email===String(email||"").toLowerCase())?.name||"";
const memberLabel=m=>m.clinic_name?`${m.clinic_name} ${m.owner_name||""} 원장`.trim():(m.admin_role&&adminNameOf(m.email))||(m.email||"");
const memberMatches=(m,q)=>!q||[m.clinic_name,m.owner_name].some(v=>String(v||"").toLowerCase().replace(/\s/g,"").includes(q.replace(/\s/g,"")));
const myEmail=()=>String(user?.email||"").toLowerCase();
function managerCell(m){
  const current=m.manager_email||"";
  const admins=adminCache.managers;
  if(!admins){ loadAdminsQuietly(); return current?safe(m.manager_name||current):'<span class="unassigned">미지정</span>'; }
  const list=admins.some(a=>a.email===current)||!current?admins:[{email:current,name:m.manager_name},...admins];
  return `<select class="managerselect${current?"":" none"}" data-assign="${m.user_id}" aria-label="${safe(memberLabel(m))} 담당 관리자">
    <option value="" ${current?"":"selected"}>미지정</option>
    ${list.map(a=>`<option value="${safe(a.email)}" ${a.email===current?"selected":""}>${safe(a.name||a.email)}${a.email===myEmail()?" (나)":a.role==="master"?" (마스터)":""}</option>`).join("")}
  </select>`;
}
let adminsLoading=false;
async function loadAdminsQuietly(){
  if(adminsLoading || adminCache.managers) return;
  adminsLoading=true;
  try { adminCache.managers=await adminCall("admin_manager_choices") ?? []; } catch { adminCache.managers=[]; }
  adminsLoading=false;
  if(tab==="members" && !viewingMember) refreshMemberList();
}
async function assignManager(target,manager){
  try { await adminCall("admin_assign",{target,manager:manager||null}); }
  catch(error){ alert("담당자를 바꾸지 못했습니다. ("+error.message+")"); }
  adminCache.logs=null;
  adminCache.members=null;
  render();
}
async function setOpened(target){
  const m=[...(adminCache.analysis||[]),...(adminCache.members||[])].find(x=>x.user_id===target);
  if(!m) return;
  const answer=prompt(`${m.clinic_name} ${m.owner_name} 원장\n사업자등록증의 개업연월일을 입력하세요. (예: 2026-03-02)\n개업 예정일(오늘 이후 날짜)도 입력할 수 있습니다.\n비우고 확인을 누르면 개업일을 지웁니다.`,m.opened_on||"");
  if(answer===null) return;
  const value=answer.trim().replace(/[.\/]/g,"-");
  if(value && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)){ alert("날짜를 2026-03-02 형식으로 입력해 주세요."); return; }
  try { await adminCall("admin_set_opened",{target,opened:value||null}); }
  catch(error){ alert("개업일을 저장하지 못했습니다. ("+error.message+")"); return; }
  adminCache.members=null; adminCache.logs=null; adminCache.analysis=null;
  render();
}
// 마스터: 회원 사업장 정보 수정 (승인 상태와 가계부는 그대로)
function openProfileEdit(id){
  const m=(adminCache.members||[]).find(x=>x.user_id===id);
  if(!m) return;
  let d=document.querySelector("#profileDialog");
  if(!d){ d=document.createElement("dialog"); d.id="profileDialog"; d.className="jointdialog"; d.setAttribute("aria-labelledby","profileEditTitle"); document.body.appendChild(d); }
  const partner=m.joint_owner?jointPartnerOf(m):null;
  const before=String(m.opened_on||"");
  d.innerHTML=`<form id="profileEditForm" class="gateform" novalidate>
    <h2 id="profileEditTitle">회원 정보 수정</h2>
    <p class="hint">${safe(m.email||"")}<br>저장하면 바로 적용됩니다. 승인 상태와 가계부는 그대로 유지됩니다.</p>
    <label>상호<input id="peClinic" maxlength="100" value="${safe(m.clinic_name||"")}"></label>
    <label>원장 이름<input id="peOwner" maxlength="50" value="${safe(m.owner_name||"")}"></label>
    <label>사업자등록번호<input id="peBizNo" inputmode="numeric" maxlength="12" value="${safe(m.business_number||"")}">${m.joint_owner?`<small class="fieldhelp">공동명의로 연결된 ${partner?safe(partner.owner_name||"")+" ":""}원장님의 사업자등록번호도 함께 바뀝니다.</small>`:""}</label>
    <label>전화번호<input id="pePhone" type="tel" inputmode="tel" maxlength="13" value="${safe(m.phone||"")}"></label>
    <label>개업일<input id="peOpened" type="date" min="1950-01-01" max="${maxOpened()}" value="${safe(before)}"><small class="fieldhelp">잘못 입력한 날짜를 바로잡을 때만 고치세요. 폐업 후 새로 개업한 회원도 처음 개업일을 그대로 둡니다. 새 날짜로 바꾸면 그 이전 달이 개업 전 준비기간으로 계산되어 소득세 예측이 달라집니다.</small></label>
    <p class="auth-message" id="peMessage" role="alert"></p>
    <div class="dialogbtns"><button type="button" class="soft" data-profile-cancel>취소</button><button type="submit" class="primary">저장</button></div>
  </form>`;
  d.querySelector("[data-profile-cancel]").addEventListener("click",()=>d.close());
  d.querySelector("#profileEditForm").addEventListener("submit",async event=>{
    event.preventDefault();
    const value=key=>d.querySelector("#"+key).value.trim();
    const msg=d.querySelector("#peMessage");
    const clinic=value("peClinic"), owner=value("peOwner"), bizno=value("peBizNo"), tel=value("pePhone"), opened=value("peOpened");
    msg.textContent="";
    if(!clinic){ msg.textContent="상호를 입력해 주세요."; return; }
    if(!owner){ msg.textContent="원장 이름을 입력해 주세요."; return; }
    if(bizDigits({business_number:bizno})!==bizDigits(m) && !validBizNo(bizno)){ msg.textContent="사업자등록번호를 다시 확인해 주세요. (숫자 10자리)"; return; }
    if((tel || m.phone) && !validPhone(tel)){ msg.textContent="전화번호를 다시 확인해 주세요. (예: 010-1234-5678)"; return; }
    if((opened || before) && (!/^\d{4}-\d{2}-\d{2}$/.test(opened) || opened>maxOpened() || opened<"1950-01-01")){ msg.textContent="개업일을 다시 확인해 주세요."; return; }
    if(before && opened!==before && !confirm(`개업일을 ${before}에서 ${opened}로 바꿀까요?\n\n이 회원의 소득세 예측이 달라질 수 있습니다.`)) return;
    const button=d.querySelector('button[type="submit"]');
    button.disabled=true;
    try { await adminCall("admin_update_profile",{target:id,clinic,owner,bizno,tel,opened:opened||null}); }
    catch(error){
      button.disabled=false;
      msg.textContent=error.code==="PGRST202"?"서버에 새 기능이 아직 설치되지 않았습니다. Supabase에서 SQL을 먼저 실행해 주세요.":"저장하지 못했습니다. ("+error.message+")";
      return;
    }
    d.close();
    adminCache.members=null; adminCache.logs=null; adminCache.analysis=null;
    render();
  });
  d.showModal();
}
let memberStatusFilter = "all";
const statusName={pending:"승인 대기",approved:"승인",rejected:"반려",none:"정보 미제출"};
const memberStatus=m=>m.status||"none";
// ---------- 공동명의 연결 (관리자) ----------
const bizDigits=m=>String(m?.business_number||"").replace(/\D/g,"");
function jointCandidates(m){
  const b=bizDigits(m);
  return (adminCache.members||[]).filter(x=>x.user_id!==m.user_id && b && bizDigits(x)===b && !x.joint_owner);
}
function jointPartnerOf(m){
  return (adminCache.members||[]).find(x=>x.user_id!==m.user_id && x.joint_owner && x.joint_owner===m.joint_owner);
}
function jointCell(m,bizCount,master){
  if(m.joint_owner){
    const p=jointPartnerOf(m);
    return `<br><span class="jointbadge">공동명의 · 지분 ${Number(m.joint_share)}%</span>${p?`<br><span class="muted small">함께: ${safe(p.owner_name||p.email)} 원장 ${Number(p.joint_share)}%</span>`:""}${m.joint_owner===m.user_id?'<br><span class="muted small">대표 장부</span>':""}
      ${master?`<div class="jointbtns"><button class="linkbtn" data-joint-share="${m.user_id}">지분 변경</button><button class="linkbtn danger" data-joint-unlink="${m.user_id}">연결 해제</button></div>`:""}`;
  }
  if(bizCount[bizDigits(m)]>1){
    const can=master && m.status==="approved" && jointCandidates(m).some(x=>x.status==="approved");
    return `<br><span class="dupbadge">같은 사업자번호</span>${can?`<div class="jointbtns"><button class="linkbtn" data-joint-link="${m.user_id}">공동명의 연결</button></div>`:""}`;
  }
  return "";
}
function jointDialog(){
  let d=document.querySelector("#jointDialog");
  if(!d){ d=document.createElement("dialog"); d.id="jointDialog"; d.className="jointdialog"; document.body.appendChild(d); }
  return d;
}
function openJointLink(id){
  const all=adminCache.members||[];
  const a=all.find(m=>m.user_id===id);
  const cands=jointCandidates(a).filter(x=>x.status==="approved");
  if(!a || !cands.length) return alert("연결할 수 있는 같은 사업자번호 회원이 없습니다. 두 원장님 모두 승인된 상태여야 합니다.");
  const b=cands[0];
  const label=m=>`<span><b>${safe(m.owner_name||"")} 원장</b><br><span class="muted small">최근 입력 ${m.last_input_on?String(m.last_input_on).replace(/-/g,"."):"없음"} · 저장 ${when(m.saved_at)}</span></span>`;
  const d=jointDialog();
  d.innerHTML=`<form method="dialog" id="jointForm" class="jointform">
    <h2>공동명의 연결</h2>
    <p class="hint">${safe(a.clinic_name||"")} · ${safe(a.business_number||"")}</p>
    ${cands.length>1?`<label>함께 연결할 원장<select id="jointOther">${cands.map(c=>`<option value="${c.user_id}">${safe(c.owner_name||c.email)} 원장</option>`).join("")}</select></label>`:`<input type="hidden" id="jointOther" value="${b.user_id}">`}
    <fieldset><legend>공동 장부로 쓸 장부</legend>
      <label class="radioline"><input type="radio" name="jointKeep" value="${a.user_id}" checked>${label(a)}</label>
      <label class="radioline" id="jointKeepOtherLabel"><input type="radio" name="jointKeep" value="${b.user_id}">${label(b)}</label>
    </fieldset>
    <label>손익분배비율 · ${safe(a.owner_name||"")} 원장 (%)<input id="jointShare" inputmode="decimal" value="50"></label>
    <p class="hint" id="jointShareHint">${safe(b.owner_name||"")} 원장 50%</p>
    <p class="hint">고르지 않은 원장님의 장부는 지워지지 않고 보관됩니다. 소득세 예측의 개인 설정(노란우산, 공제, 기납부세액 등)은 원장님마다 따로 유지됩니다. 연결하면 두 원장님은 한 번에 한 분만 로그인할 수 있습니다.</p>
    <p class="auth-message" id="jointMessage" role="alert"></p>
    <div class="dialogbtns"><button type="button" class="soft" data-joint-cancel>취소</button><button type="submit" class="primary">연결하기</button></div>
  </form>`;
  const otherSel=d.querySelector("#jointOther");
  const refresh=()=>{
    const other=all.find(m=>m.user_id===otherSel.value)||b;
    const share=Number(d.querySelector("#jointShare").value);
    d.querySelector("#jointShareHint").textContent=`${other.owner_name||""} 원장 ${share>0&&share<100?Math.round((100-share)*100)/100:"—"}%`;
    const r=d.querySelector('#jointKeepOtherLabel');
    const checked=r.querySelector("input").checked;
    r.innerHTML=`<input type="radio" name="jointKeep" value="${other.user_id}" ${checked?"checked":""}>${label(other)}`;
  };
  d.querySelector("#jointShare").addEventListener("input",refresh);
  otherSel.addEventListener?.("change",refresh);
  d.querySelector("[data-joint-cancel]").addEventListener("click",()=>d.close());
  d.querySelector("#jointForm").addEventListener("submit",async event=>{
    event.preventDefault();
    const share=Number(d.querySelector("#jointShare").value);
    const msg=d.querySelector("#jointMessage");
    if(!(share>0 && share<100)){ msg.textContent="손익분배비율은 0보다 크고 100보다 작게 입력해 주세요."; return; }
    const keep=d.querySelector('input[name="jointKeep"]:checked').value;
    const other=otherSel.value;
    const keepShare=keep===a.user_id?share:100-share;
    if(!confirm("두 원장님을 공동명의로 연결할까요?")) return;
    try {
      await adminCall("admin_link_partners",{member_a:a.user_id,member_b:other,keep,keep_share:keepShare});
      d.close(); adminCache.members=null; adminCache.analysis=null; render();
    } catch(error){ msg.textContent="연결하지 못했습니다. ("+error.message+")"; }
  });
  d.showModal();
}
async function changeJointShare(id){
  const m=(adminCache.members||[]).find(x=>x.user_id===id);
  const p=m&&jointPartnerOf(m);
  const v=prompt(`${m?.owner_name||""} 원장님의 손익분배비율(%)을 입력하세요.${p?`\n나머지는 ${p.owner_name||""} 원장님 몫이 됩니다.`:""}`,String(Number(m?.joint_share)||50));
  if(v==null) return;
  const share=Number(v);
  if(!(share>0 && share<100)) return alert("0보다 크고 100보다 작게 입력해 주세요.");
  try { await adminCall("admin_set_share",{member:id,member_share:share}); adminCache.members=null; adminCache.analysis=null; render(); }
  catch(error){ alert("바꾸지 못했습니다. ("+error.message+")"); }
}
async function unlinkJoint(id){
  const m=(adminCache.members||[]).find(x=>x.user_id===id);
  const p=m&&jointPartnerOf(m);
  if(!confirm(`${m?.owner_name||""} 원장${p?` · ${p.owner_name||""} 원장`:""}의 공동명의 연결을 해제할까요?\n\n지금의 공동 장부가 두 원장님에게 각각 복사되고, 이후로는 따로 입력하게 됩니다. 소득세 예측 개인 설정은 각자 돌려받습니다.`)) return;
  try { await adminCall("admin_unlink_partners",{member:id}); adminCache.members=null; adminCache.analysis=null; render(); }
  catch(error){ alert("해제하지 못했습니다. ("+error.message+")"); }
}
function depRequestCell(m){
  if(!m.dep_requested_at) return "";
  const canClear = adminRole==="master" || m.manager_email===myEmail();
  return `<div class="depreqbadge">감가상각 입력 요청 · ${m.dep_request_year}년<span class="muted small"> ${when(m.dep_requested_at)}</span>${canClear?`<button class="linkbtn" data-dep-done="${m.user_id}">요청 완료</button>`:""}</div>`;
}
async function testNotify(button){
  const msg=document.querySelector("#testNotifyMsg");
  button.disabled=true;
  try {
    const sent=await adminCall("admin_test_notify");
    msg.textContent=sent?"시험 메일을 보냈습니다. 1~2분 안에 마스터 메일함을 확인해 주세요. (스팸함도 확인)":"보내지 못했습니다. Supabase Vault에 resend_api_key가 있는지 확인해 주세요.";
  } catch(error){ msg.textContent="보내지 못했습니다. install.sql을 다시 실행했는지 확인해 주세요. ("+error.message+")"; }
  setTimeout(()=>{ button.disabled=false; },5000);
}
async function clearDepRequest(id){
  if(!confirm("감가상각 입력 요청을 완료 처리할까요?\n(리셋을 입력하면 자동으로 완료됩니다)")) return;
  try { await adminCall("admin_clear_dep_request",{target:id}); adminCache.members=null; render(); }
  catch(error){ alert("처리하지 못했습니다. ("+error.message+")"); }
}
// ---------- 회원 목록 소득률 높음 표시 (입력 3개월 이상 회원) ----------
const HIGH_RATE_RED=40, HIGH_RATE_ORANGE=30, HIGH_RATE_MIN_MONTHS=3;
let highRateOnly=false, rateLoading=false;
const rateMemo={key:null,source:null,map:new Map()};
async function loadRatesQuietly(){
  if(rateLoading || adminCache.analysis) return;
  rateLoading=true;
  try { adminCache.analysis=await adminCallAll("admin_all_ledgers"); } catch { adminCache.analysis=[]; }
  rateLoading=false;
  if(tab==="members" && !viewingMember) render();
}
// 회원별 소득률 (선택한 귀속연도, 입력한 달만 합산). 입력 3개월 미만이면 표시하지 않는다.
function memberRate(m){
  if(!adminCache.analysis) return null;
  if(rateMemo.key!==year || rateMemo.source!==adminCache.analysis){
    rateMemo.map=new Map();
    adminCache.analysis.forEach(a=>{
      const t=summarizeMember(a.ledger,year,"entered",a.opened_on);
      if(t && t.months>=HIGH_RATE_MIN_MONTHS && t.manualRate!==null) rateMemo.map.set(a.user_id,{rate:t.manualRate,months:t.months});
    });
    rateMemo.key=year; rateMemo.source=adminCache.analysis;
  }
  return rateMemo.map.get(m.joint_owner||m.user_id) || rateMemo.map.get(m.user_id) || null;
}
const highRateLevel=r=>!r?null:r.rate>=HIGH_RATE_RED?"red":r.rate>=HIGH_RATE_ORANGE?"orange":null;
function highRateBadge(m){
  const r=memberRate(m), level=highRateLevel(r);
  if(!level) return "";
  return `<br><span class="highrate ${level}" title="${year}년 입력 ${r.months}개월 기준 소득률 (소득 ÷ 매출)">소득률 높음 ${r.rate.toFixed(1)}%</span>`;
}
function consentBadge(m){
  if(!newRules() || !adminCache.consents || m.admin_role) return "";
  return adminCache.consents.get(m.user_id)?.policy_version===POLICY_VERSION?"":'<br><span class="muted small">새 약관 동의 전</span>';
}
// ---------- 회원 목록 광고 동의 (선택 동의) ----------
// 광고성 정보 받기에 동의한 기록이 있는 회원만 동의로 보고, 기록이 없으면 광고X
let adFilter="all";
const adAgreed=m=>adminCache.consents?.get(m.user_id)?.ad_agreed===true;
const adBadge=m=>adAgreed(m)?"":' <span class="adx" title="광고성 정보 수신에 동의하지 않은 회원입니다. 상담 권유 메일·문자·전화를 보내지 마세요.">광고X</span>';
// ---------- 회원 목록 거르기 · 쪽 나누기 (전체 회원을 거른 뒤 20명씩 보여 준다) ----------
const MEMBER_PAGE_SIZE=20;
let memberPage=1;
// 광고 동의를 뺀 나머지 조건(상태·소득률·담당자·검색)에 맞는 회원
function membersBeforeAd(){
  const q=memberFilter.trim().toLowerCase();
  const byManager=m=>managerFilter==="all" ? true
    : managerFilter==="mine" ? m.manager_email===myEmail()
    : managerFilter==="none" ? !m.manager_email
    : m.manager_email===managerFilter;
  return (adminCache.members||[]).filter(m=>(memberStatusFilter==="all" || memberStatus(m)===memberStatusFilter) && byManager(m) &&
    memberMatches(m,q) && (!highRateOnly || highRateLevel(memberRate(m)))).sort((a,b)=>(b.dep_requested_at?1:0)-(a.dep_requested_at?1:0));
}
function memberListParts(){
  const base=membersBeforeAd(), agreed=base.filter(adAgreed).length;
  const list=adFilter==="all"?base:base.filter(m=>adAgreed(m)===(adFilter==="yes"));
  const pages=Math.max(1,Math.ceil(list.length/MEMBER_PAGE_SIZE));
  memberPage=Math.min(Math.max(1,memberPage),pages);
  const from=(memberPage-1)*MEMBER_PAGE_SIZE;
  return {ads:adChips(base.length,agreed),rows:memberRows(list.slice(from,from+MEMBER_PAGE_SIZE)),pager:memberPager(list.length,pages,from)};
}
function adChips(total,agreed){
  const chip=(key,label,n)=>`<button class="chip" data-ad-filter="${key}" aria-pressed="${adFilter===key}">${label} ${n}</button>`;
  return `<span class="adlabel">${highRateOnly?'<b class="highrate red">소득률 높음</b> 중 ':""}광고 동의</span>${chip("all","전체",total)}${chip("yes","동의",agreed)}${chip("no","미동의(광고X)",total-agreed)}`;
}
function memberPager(total,pages,from){
  if(!total) return "";
  const first=Math.max(1,Math.min(memberPage-2,pages-4)), last=Math.min(pages,first+4);
  const go=(page,label,extra="")=>`<button class="soft" data-member-page="${page}" ${extra}>${label}</button>`;
  const numbers=Array.from({length:last-first+1},(_,i)=>first+i).map(n=>go(n,n,n===memberPage?'aria-current="page"':`aria-label="${n}쪽"`)).join("");
  return `<span class="muted small">${total}명 중 ${from+1}–${Math.min(total,from+MEMBER_PAGE_SIZE)}번째</span>${pages>1?`<div class="pagebuttons">${go(1,"처음",memberPage===1?"disabled":"")}${go(memberPage-1,"이전",memberPage===1?"disabled":"")}${numbers}${go(memberPage+1,"다음",memberPage===pages?"disabled":"")}${go(pages,"마지막",memberPage===pages?"disabled":"")}</div>`:""}`;
}
// 검색어를 지우지 않도록 표와 숫자만 다시 그린다. 조건이 바뀌면 1쪽으로 돌아간다
function refreshMemberList(page=memberPage){
  if(!document.querySelector("#memberRows")) return;
  memberPage=page;
  const {ads,rows,pager}=memberListParts();
  document.querySelector("#adChips").innerHTML=ads;
  document.querySelector("#memberRows").innerHTML=rows;
  document.querySelector("#memberPager").innerHTML=pager;
}
function memberRows(list){
  const bizCount={};
  (adminCache.members||[]).forEach(m=>{ const b=bizDigits(m); if(b) bizCount[b]=(bizCount[b]||0)+1; });
  if(!list.length) return `<tr><td colspan="6" class="empty">${memberFilter.trim()||adFilter!=="all"||memberStatusFilter!=="all"||managerFilter!=="all"||highRateOnly?"조건에 맞는 회원이 없습니다.":"가입한 회원이 없습니다."}</td></tr>`;
  const master=adminRole==="master";
  return list.map(m=>{
    const st=memberStatus(m);
    const review=master && m.status ? (st==="pending"
      ? `<button class="primary small" data-review="approved" data-target="${m.user_id}">승인</button><button class="soft delete-row" data-review="rejected" data-target="${m.user_id}">반려</button>`
      : st==="approved" ? `<button class="soft delete-row" data-review="rejected" data-target="${m.user_id}">승인 취소</button>`
      : `<button class="primary small" data-review="approved" data-target="${m.user_id}">승인</button>`) : "";
    const hr=highRateLevel(memberRate(m));
    return `<tr class="${st==="pending"?"pendingrow":""}${m.dep_requested_at?" depreqrow":""}${hr?" highrate-"+hr:""}">
    <td>${depRequestCell(m)}${m.clinic_name?`<strong>${safe(m.clinic_name)}</strong><br>${safe(m.owner_name)} 원장`:(m.admin_role&&adminNameOf(m.email)?`<strong>${safe(adminNameOf(m.email))}</strong>`:`<span class="muted">정보 미제출</span><br><span class="muted small">${safe(m.email)}</span>`)}${m.admin_role?` <span class="rolebadge small">${roleName[m.admin_role]}</span>`:""}${m.confirmed?"":'<br><span class="muted small">메일 미인증</span>'}${highRateBadge(m)||"<br>"}${adBadge(m)}${consentBadge(m)}</td>
    <td>${m.business_number?`${safe(m.business_number)}${m.phone?`<br><span class="memberphone">${safe(m.phone)}</span>`:""}${jointCell(m,bizCount,master)}`:'<span class="muted">—</span>'}</td>
    <td class="managercell">${managerCell(m)}</td>
    <td><span class="statusbadge ${st}">${statusName[st]}</span>${st==="rejected"&&m.reject_reason?`<br><span class="muted small">${safe(m.reject_reason)}</span>`:""}${m.submitted_at?`<br><span class="muted small">제출 ${when(m.submitted_at)}</span>`:""}</td>
    <td><span class="muted small">가입 ${when(m.joined_at)}<br>로그인 ${when(m.last_sign_in_at)}<br>최근 입력 ${m.last_input_on?String(m.last_input_on).replace(/-/g,"."):"—"}</span></td>
    <td class="actions"><div class="actionbtns">${review}<button class="soft" data-view-member="${m.user_id}" data-email="${safe(memberLabel(m))}">보기</button>${!master&&m.manager_email===myEmail()&&m.clinic_name?`<button class="soft" data-edit-dep="${m.user_id}" data-email="${safe(memberLabel(m))}" title="담당 회원의 감가상각 리셋을 입력합니다">편집</button>`:""}${master&&m.clinic_name?`<button class="soft" data-edit-profile="${m.user_id}">정보 수정</button>`:""}${master?`<button class="soft" data-edit-member="${m.user_id}" data-email="${safe(memberLabel(m))}">편집</button>${m.admin_role?"":`<button class="soft delete-row" data-delete-member="${m.user_id}" data-email="${safe(m.clinic_name||m.email)}" data-label="${safe(memberLabel(m))}">탈퇴</button>`}`:""}</div></td>
  </tr>`;}).join("");
}
function updatePendingBadge(){
  const count=(adminCache.members||[]).filter(m=>m.status==="pending").length;
  const button=document.querySelector('#adminNav [data-tab="members"]');
  button.querySelector(".navcount")?.remove();
  if(count) button.insertAdjacentHTML("beforeend",`<span class="navcount">${count}</span>`);
}
// ---------- 사용 현황 (관리자) ----------
const usageState={days:"30"};
let usageLoading=false;
async function loadUsage(){
  if(usageLoading) return;
  usageLoading=true;
  try {
    const [daily,summary]=await Promise.all([adminCall("admin_usage_daily",{days:Number(usageState.days)}),adminCall("admin_usage_summary")]);
    adminCache.usage={daily:daily||[],summary:(summary||[])[0]||{}};
  } catch(error){ adminCache.usage={daily:[],summary:{},error:error.message}; }
  usageLoading=false;
  if(tab==="usage" && !viewingMember) render();
}
function usagePage(){
  if(!adminCache.usage){ loadUsage(); return heading("사용 현황","불러오는 중입니다…"); }
  const {daily,summary:sm,error}=adminCache.usage;
  const approved=sm.approved||0;
  const share=n=>approved?` <small>(${Math.round(100*(n||0)/approved)}%)</small>`:"";
  const card=(label,n,sub)=>`<div class="metric"><span>${label}</span><strong>${n||0}명${share(n)}</strong>${sub?`<small class="muted">${sub}</small>`:""}</div>`;
  const maxLogins=Math.max(1,...daily.map(d=>d.login_users)), maxInputs=Math.max(1,...daily.map(d=>d.input_users));
  const bar=(v,max,cls)=>`<span class="usagebar ${cls}"><b style="width:${100*v/max}%"></b><em>${v}</em></span>`;
  const dayName=d=>`${String(d).slice(5).replace("-",".")} (${"일월화수목금토"[new Date(d+"T12:00:00Z").getUTCDay()]})`;
  const totals=daily.reduce((t,d)=>({logins:t.logins+d.logins,saves:t.saves+d.saves}),{logins:0,saves:0});
  return heading("사용 현황",`승인 회원 ${approved}명 기준 · 관리자 계정은 빼고 셉니다 · 한국 시간 기준`,'<button class="soft" data-refresh="usage">새로고침</button>')+
    (error?`<p class="rejectbox">사용 현황을 불러오지 못했습니다. Supabase에서 install.sql을 다시 실행했는지 확인해 주세요. (${safe(error)})</p>`:"")+
    `<div class="metrics usagemetrics">${card("최근 7일 입력한 회원",sm.input7)}${card("최근 30일 입력한 회원",sm.input30)}${card("최근 90일 입력한 회원",sm.input90)}${card("최근 7일 로그인한 회원",sm.login7,`30일: ${sm.login30||0}명`)}</div>
    <section class="panel"><div class="panelhead"><div><h2>날짜별 사용</h2><p class="hint">기간 합계: 로그인 ${totals.logins}회 · 저장 ${totals.saves}회</p></div>
      <label class="managerfilter">기간<select data-usage-days>${[["7","최근 7일"],["30","최근 30일"],["90","최근 90일"]].map(([v,t])=>`<option value="${v}" ${usageState.days===v?"selected":""}>${t}</option>`).join("")}</select></label></div>
    <div class="scroll"><table class="admintable usagetable"><thead><tr><th>날짜</th><th>로그인한 회원</th><th class="num">로그인 횟수</th><th>입력한 회원</th><th class="num">저장 횟수</th></tr></thead><tbody>
    ${daily.map(d=>`<tr class="${new Date(d.day+"T12:00:00Z").getUTCDay()%6===0?"weekend":""}"><td>${dayName(d.day)}</td><td>${bar(d.login_users,maxLogins,"login")}</td><td class="num">${d.logins}</td><td>${bar(d.input_users,maxInputs,"input")}</td><td class="num">${d.saves}</td></tr>`).join("")}
    </tbody></table></div>
    <p class="hint">로그인은 로그인 버튼이나 메일 링크로 들어온 횟수입니다. 이미 로그인된 채로 다시 연 것은 세지 않습니다. 저장 횟수는 회원 본인이 가계부를 고쳐 자동 저장된 횟수로, 몇 칸을 연달아 입력하면 여러 번으로 셀 수 있습니다. 관리자가 편집한 것은 넣지 않습니다.${sm.tracking_since?` 기록은 ${String(sm.tracking_since).replace(/-/g,".")}부터 쌓였습니다.`:" 아직 쌓인 기록이 없습니다."}</p></section>`;
}
function membersPage(){
  if(!adminCache.members){ loadAdmin("members"); return heading("회원 목록","회원 목록을 불러오는 중입니다…"); }
  updatePendingBadge();
  if(!adminCache.analysis) loadRatesQuietly();
  const all=adminCache.members;
  const count=key=>key==="all"?all.length:all.filter(m=>memberStatus(m)===key).length;
  const chips=["all","pending","approved","rejected","none"].map(k=>`<button class="chip" data-member-filter="${k}" aria-pressed="${memberStatusFilter===k}">${k==="all"?"전체":statusName[k]} ${count(k)}</button>`).join("");
  const managers=[...new Set(all.map(m=>m.manager_email).filter(Boolean))].sort();
  const mineCount=all.filter(m=>m.manager_email===myEmail()).length;
  const noneCount=all.filter(m=>!m.manager_email).length;
  const managerSelect=`<label class="managerfilter">담당자<select data-manager-filter>
    <option value="all" ${managerFilter==="all"?"selected":""}>전체</option>
    <option value="mine" ${managerFilter==="mine"?"selected":""}>내 담당 (${mineCount}명)</option>
    <option value="none" ${managerFilter==="none"?"selected":""}>미지정 (${noneCount}명)</option>
    ${managers.filter(e=>e!==myEmail()).map(e=>`<option value="${safe(e)}" ${managerFilter===e?"selected":""}>${safe(all.find(m=>m.manager_email===e)?.manager_name||e)} (${all.filter(m=>m.manager_email===e).length}명)</option>`).join("")}
  </select></label>`;
  const depCount=all.filter(m=>m.dep_requested_at).length;
  const highCount=adminCache.analysis?all.filter(m=>highRateLevel(memberRate(m))).length:null;
  const highChip=highCount===null?`<span class="muted small">소득률 계산 중…</span>`:`<button class="chip highratechip" data-high-rate aria-pressed="${highRateOnly}">소득률 높음 ${highCount}</button>`;
  const {ads,rows,pager}=memberListParts();
  return heading("회원 목록",`전체 ${all.length}명 · 승인 대기 ${count("pending")}명 · 담당 미지정 ${noneCount}명${depCount?` · <b class="depreqcount">감가상각 입력 요청 ${depCount}명</b>`:""}`,'<button class="soft" data-refresh="members">새로고침</button>')+
    `<section class="panel"><div class="memberfilters"><div class="chips">${chips}${highChip}</div>${managerSelect}<label class="membersearch">검색<input type="search" data-member-search placeholder="상호, 원장 이름" value="${safe(memberFilter)}"></label><div class="chips adchips" id="adChips" role="group" aria-label="광고 동의로 거르기">${ads}</div></div>
    <div class="scroll"><table class="admintable membertable"><thead><tr><th>상호 · 원장</th><th>사업자등록번호<br>전화번호</th><th>담당</th><th>상태</th><th>가입 · 로그인</th><th>관리</th></tr></thead><tbody id="memberRows">${rows}</tbody></table></div>
    <div class="memberpager" id="memberPager" role="group" aria-label="쪽 이동">${pager}</div>
    <p class="hint"><span class="adx">광고X</span> 광고성 정보 수신(선택)에 동의하지 않은 회원입니다. 매출과 소득률은 볼 수 있지만, 상담 권유 메일·문자·전화는 보내지 마세요. 아직 동의 여부를 고르지 않은 회원도 광고X로 표시합니다.${adminCache.consents?"":" <b>지금은 동의 기록이 없거나 불러오지 못해 모두 광고X로 표시했습니다.</b>"}</p>
    <p class="hint">${adminRole==="master"?"승인하면 회원이 바로 가계부를 이용할 수 있습니다. 반려할 때 적은 사유는 회원에게 보입니다. 담당 칸에서 회원마다 담당 관리자를 지정하거나 바꿀 수 있습니다. 모든 관리자가 바꿀 수 있고, 바꾼 내용은 관리 기록에 남습니다. 정보 수정: 상호·사업자번호·전화번호·개업일 수정, 보기: 읽기 전용, 편집: 회원 가계부 수정, 탈퇴: 계정과 가계부 영구 삭제.":"관리자 권한으로는 회원 정보와 가계부를 읽기 전용으로 볼 수 있습니다. 내가 담당하는 회원은 <b>편집</b> 버튼으로 감가상각 리셋(전년도 말 감가상각 잔액)을 입력할 수 있습니다. 승인·반려는 마스터만 할 수 있습니다. 담당 칸에서 회원마다 담당 관리자를 지정하거나 바꿀 수 있고, 바꾼 내용은 관리 기록에 남습니다."} 회원 가계부를 열면 관리 기록에 남습니다.</p>
    <p class="hint"><span class="highrate red">소득률 높음</span> 빨간색은 소득률 ${HIGH_RATE_RED}% 이상, <span class="highrate orange">소득률 높음</span> 주황색은 ${HIGH_RATE_ORANGE}% 이상 ${HIGH_RATE_RED}% 미만입니다. 오른쪽 위 귀속연도(${year}년)에 ${HIGH_RATE_MIN_MONTHS}개월 이상 입력한 회원만, 입력한 달의 매출·비용으로 계산합니다 (소득 ÷ 매출, 소득률 분석과 같은 계산식). 소득률을 계산하려고 회원 가계부를 불러오므로 관리 기록에 '소득률 분석 열람'이 남습니다.</p>
    <p class="hint">사업자등록번호가 실제로 등록된 번호인지는 <a href="https://www.hometax.go.kr" target="_blank" rel="noopener">홈택스</a>의 사업자등록 상태 조회에서 확인할 수 있습니다. 같은 사업자등록번호로 여러 계정이 가입하면 <span class="dupbadge">같은 사업자번호</span> 표시가 붙습니다. 공동명의 원장님이라면 마스터가 <b>공동명의 연결</b>로 두 계정이 장부 하나를 함께 쓰게 할 수 있습니다 (2명까지, 한 번에 한 분만 로그인). 소득률 분석과 통계에는 사업장 1개로 나옵니다.</p></section>`;
}
async function reviewMember(target,decision){
  const m=(adminCache.members||[]).find(x=>x.user_id===target);
  if(!m) return;
  const who=memberLabel(m);
  let reason=null;
  if(decision==="approved"){
    if(!confirm(`${who}\n사업자등록번호 ${m.business_number}\n\n승인하면 바로 택스차트를 이용할 수 있습니다. 승인할까요?`)) return;
  } else {
    reason=prompt(`${who}\n${m.status==="approved"?"승인을 취소하면 회원이 가계부를 이용할 수 없게 됩니다.":"반려합니다."}\n\n회원에게 보여 줄 사유를 적어 주세요. (비워 둬도 됩니다)`,"");
    if(reason===null) return;
  }
  try { await adminCall("admin_review",{target,decision,reason}); }
  catch(error){ alert("처리하지 못했습니다. ("+error.message+")"); return; }
  adminCache.members=null; adminCache.logs=null;
  render();
}
function adminsPage(){
  if(!adminCache.admins){ loadAdmin("admins"); return heading("관리자 관리","불러오는 중입니다…"); }
  return heading("관리자 관리","관리자를 초대하거나 해제합니다.")+
    `<section class="panel"><h2>관리자 초대</h2>
    <form class="inviteform" id="inviteForm"><input type="email" id="inviteEmail" placeholder="초대할 이메일 주소" required><button class="primary" type="submit">초대하기</button></form>
    <p class="hint">초대한 관리자는 모든 회원의 가계부를 <b>읽기 전용</b>으로 볼 수 있고, 자기가 담당하는 회원의 <b>감가상각 리셋</b>만 입력할 수 있습니다. 편집·탈퇴·관리자 초대는 마스터만 할 수 있습니다.</p>
    <p class="hint">초대받은 사람은 택스차트에 <b>같은 이메일로 회원가입</b>(이미 회원이면 생략)한 뒤, 로그인 화면 아래의 <b>관리자 로그인</b>으로 들어오면 됩니다. 초대 메일은 자동으로 가지 않으니 직접 알려 주세요.</p></section>
    <section class="panel"><h2>새 가입 알림 메일</h2>
    <p class="hint">새 회원이 사업장 정보를 제출해 <b>승인 대기</b>가 되면 마스터 계정 이메일로 알림 메일이 갑니다. Supabase Vault에 Resend 키(resend_api_key)를 넣어 두어야 보내집니다.</p>
    <button class="soft" type="button" data-test-notify>알림 메일 시험 보내기</button> <span class="hint" id="testNotifyMsg"></span></section>
    <section class="panel"><h2>2단계 인증(OTP) 초기화</h2>
    <p class="hint">휴대폰을 바꾸거나 OTP 앱을 지워 로그인하지 못하는 회원·관리자의 OTP를 지웁니다. 반드시 본인 확인(전화 등) 후에 진행하세요. 관리 기록에 남습니다.</p>
    <form class="inviteform" id="otpResetForm"><input type="email" id="otpResetEmail" placeholder="초기화할 계정 이메일" required><button class="soft" type="submit">OTP 초기화</button></form></section>
    <section class="panel"><h2>관리자 명단</h2><div class="scroll"><table class="admintable"><thead><tr><th>이름</th><th>이메일</th><th>권한</th><th>가입 여부</th><th>초대한 사람</th><th>등록일</th><th>관리</th></tr></thead><tbody>
    ${adminCache.admins.map(a=>`<tr><td>${a.name?safe(a.name):'<span class="muted">미입력</span>'}</td><td class="emailcell">${safe(a.email)}</td><td><span class="rolebadge small">${roleName[a.role]||a.role}</span></td><td>${a.signed_up?"가입 완료":'<span class="muted">아직 가입 전</span>'}</td><td>${safe(a.invited_by||"—")}</td><td>${when(a.created_at)}</td><td>${a.role==="master"?"":`<button class="soft delete-row" data-remove-admin="${safe(a.email)}">해제</button>`}</td></tr>`).join("")}
    </tbody></table></div></section>`;
}
const actionName={depclear:"감가상각 요청 완료",link:"공동명의 연결",unlink:"공동명의 해제",share:"손익분배비율 변경",depreset:"감가상각 리셋 입력",assign:"담당 지정",unassign:"담당 해제",opened:"개업일 수정",profile:"회원 정보 수정",mfareset:"OTP 초기화",summary:"소득률 분석 열람",view:"가계부 열람",edit:"가계부 편집",delete:"회원 탈퇴 처리",invite:"관리자 초대",remove:"관리자 해제",approve:"가입 승인",reject:"반려·승인 취소"};
function logsPage(){
  if(!adminCache.logs){ loadAdmin("logs"); return heading("관리 기록","불러오는 중입니다…"); }
  return heading("관리 기록","관리자가 회원 정보를 열람·편집·삭제한 기록입니다. (최근 200건)",'<button class="soft" data-refresh="logs">새로고침</button>')+
    `<section class="panel"><div class="scroll"><table class="admintable"><thead><tr><th>일시</th><th>관리자</th><th>작업</th><th>대상</th></tr></thead><tbody>
    ${adminCache.logs.length?adminCache.logs.map(g=>`<tr><td>${when(g.at)}</td><td>${safe(g.admin_name||g.admin_email)}</td><td>${actionName[g.action]||safe(g.action)}</td><td>${safe(g.target_name||g.target_email||"—")}</td></tr>`).join(""):'<tr><td colspan="4" class="empty">기록이 없습니다.</td></tr>'}
    </tbody></table></div><p class="hint">개인정보 보호를 위해 관리 기록은 임의로 지울 수 없으며, 2년이 지나면 자동으로 삭제됩니다.</p></section>`;
}
// ---------- 소득률 분석 (관리자·마스터) ----------
const analysisState={basis:"entered",min:"",max:"",sort:"rate",q:"",approvedOnly:true,tenure:"all",group:"band",minMonths:"1"};
const analysisMemo={key:null,source:null,rows:[]};
// 회원 가계부 화면과 같은 계산식(yearLedger)으로 연간 합계를 낸다.
function summarizeMember(raw,y,basis,opened=null){
  const saved=data, savedJoint=joint;
  openedOverride=opened;
  try {
    const copy=normalize(structuredClone(raw ?? {}));
    migrateCarry(copy);
    joint=isObject(raw?._joint)?raw._joint:null;   // 공동명의 사업장은 1개 행, 보험료는 지분별로 추정
    data=copy;
    if(basis==="projection"){ const t=taxRoot(); t[y]={...(t[y]||{}),mode:"average"}; }
    const ledger=yearLedger(y);
    const total=basis==="projection"
      ? {sales:ledger.projection.sales,cost:ledger.projection.cost,income:ledger.projection.income}
      : annual(ledger.rows);
    const manual=annual(ledger.rows.filter(r=>r.hasManual));
    return {...total,months:ledger.rows.filter(r=>r.hasManual).length,rate:total.sales>0?100*total.income/total.sales:null,
      manualRate:manual.sales>0?100*manual.income/manual.sales:null};
  } catch { return null; }
  finally { data=saved; joint=savedJoint; openedOverride=undefined; }
}
// ---------- 연차 구분 (귀속연도 기준: 개업한 해가 1년차) ----------
const tenureBands=[[1,1,"1년차"],[2,2,"2년차"],[3,3,"3년차"],[4,5,"4~5년차"],[6,10,"6~10년차"],[11,999,"11년차 이상"]];
function tenureOf(m,y){
  const opened=Number(String(m.opened_on||"").slice(0,4));
  if(!opened) return null;
  return y-opened+1;
}
function tenureKey(m,y,group){
  const t=tenureOf(m,y);
  if(t===null) return "none";
  if(t<1) return "future";
  if(group==="year") return String(Math.min(t,30));
  return String(tenureBands.find(([a,b])=>t>=a&&t<=b)[0]);
}
function tenureLabel(key,group){
  if(key==="none") return "개업일 미입력";
  if(key==="future") return "그해 이후 개업";
  if(group==="year") return key==="30"?"30년차 이상":`${key}년차`;
  return tenureBands.find(([a])=>String(a)===key)?.[2]||key;
}
function tenureOptions(group){
  const keys=group==="year"?Array.from({length:30},(_,i)=>String(i+1)):tenureBands.map(([a])=>String(a));
  return [...keys,"none"];
}
function analysisRowsData(){
  const memoKey=`${year}|${analysisState.basis}`;
  if(analysisMemo.key!==memoKey || analysisMemo.source!==adminCache.analysis){
    analysisMemo.rows=(adminCache.analysis||[]).map(m=>({...m,summary:summarizeMember(m.ledger,year,analysisState.basis,m.opened_on)})).filter(m=>m.summary);
    analysisMemo.key=memoKey; analysisMemo.source=adminCache.analysis;
  }
  const min=analysisState.min===""?null:Number(analysisState.min);
  const max=analysisState.max===""?null:Number(analysisState.max);
  const q=analysisState.q.trim().toLowerCase();
  const list=analysisMemo.rows.filter(m=>{
    if(analysisState.approvedOnly && m.status!=="approved") return false;
    if(analysisState.tenure!=="all" && tenureKey(m,year,analysisState.group)!==analysisState.tenure) return false;
    if(!memberMatches(m,q)) return false;
    const r=m.summary.rate;
    if(min!==null && (r===null || r<min)) return false;
    if(max!==null && (r===null || r>max)) return false;
    return true;
  });
  const by={rate:(a,b)=>(b.summary.rate??-Infinity)-(a.summary.rate??-Infinity),rateAsc:(a,b)=>(a.summary.rate??Infinity)-(b.summary.rate??Infinity),sales:(a,b)=>b.summary.sales-a.summary.sales,income:(a,b)=>b.summary.income-a.summary.income};
  return list.sort(by[analysisState.sort]||by.rate);
}
const pct=r=>r===null?"—":r.toFixed(1)+"%";
function analysisSummary(list){
  const withSales=list.filter(m=>m.summary.sales>0);
  const sales=withSales.reduce((t,m)=>t+m.summary.sales,0);
  const income=withSales.reduce((t,m)=>t+m.summary.income,0);
  return `<strong>${list.length}명</strong> · 평균 소득률(매출 합계 기준) <strong>${sales>0?pct(100*income/sales):"—"}</strong> · 매출 합계 ${money(sales)}`;
}
function analysisRows(list){
  if(!list.length) return '<tr><td colspan="8" class="empty">조건에 맞는 회원이 없습니다.</td></tr>';
  return list.map(m=>{const t=m.summary; return `<tr>
    <td>${m.clinic_name?`<strong>${safe(m.clinic_name)}</strong><br>${safe(m.owner_name||"")} 원장`:`<span class="muted">정보 미제출</span><br><span class="muted small">${safe(m.email)}</span>`}${m.status&&m.status!=="approved"?`<br><span class="statusbadge ${m.status}">${statusName[m.status]}</span>`:""}</td>
    <td class="num">${t.months}개월</td>
    <td class="num">${money(t.sales)}</td><td class="num">${money(t.cost)}</td>
    <td class="num ${t.income<0?"negative":""}">${money(t.income)}</td>
    <td class="tenurecell">${openedCell(m)}</td>
    <td class="num"><span class="ratecell"><b style="width:${t.rate===null?0:Math.max(0,Math.min(100,t.rate))}%"></b><em>${pct(t.rate)}</em></span></td>
    <td><button class="soft" data-view-member="${m.user_id}" data-email="${safe(memberLabel(m))}">보기</button></td></tr>`;}).join("");
}
// ---------- 매출·소득률 통계 (마스터) ----------
function quantile(sorted,q){
  if(!sorted.length) return null;
  const pos=(sorted.length-1)*q, lo=Math.floor(pos), hi=Math.ceil(pos);
  return sorted[lo]+(sorted[hi]-sorted[lo])*(pos-lo);
}
function statsOf(rows){
  const sales=rows.map(m=>m.summary.sales).sort((a,b)=>a-b);
  const monthly=rows.map(m=>m.summary.sales/(analysisState.basis==="projection"?12:Math.max(1,m.summary.months))).sort((a,b)=>a-b);
  const rates=rows.map(m=>m.summary.rate).filter(r=>r!==null).sort((a,b)=>a-b);
  const sum=a=>a.reduce((t,v)=>t+v,0);
  const totalSales=sum(rows.map(m=>m.summary.sales)), totalIncome=sum(rows.map(m=>m.summary.income));
  return {n:rows.length,
    salesAvg:rows.length?totalSales/rows.length:null, salesMed:quantile(sales,.5),
    monthlyMed:quantile(monthly,.5),
    rateAvg:rates.length?sum(rates)/rates.length:null, rateMed:quantile(rates,.5),
    rateQ1:quantile(rates,.25), rateQ3:quantile(rates,.75),
    rateWeighted:totalSales>0?100*totalIncome/totalSales:null};
}
function statsBase(){
  const minMonths=Number(analysisState.minMonths)||1;
  return analysisMemo.rows.filter(m=>(!analysisState.approvedOnly||m.status==="approved") && m.summary.sales>0 && m.summary.months>=minMonths);
}
function statsRow(label,st,key){
  const active=key!=null && analysisState.tenure===key;
  const wonM=v=>v===null?"—":money(Math.round(v));
  return `<tr class="${active?"statactive":""}${key==null?" stattotal":""}"><td>${key!=null?`<button class="linkbtn statpick" data-stat-tenure="${key}">${label}</button>`:`<b>${label}</b>`}</td>
    <td class="num">${st.n}명</td><td class="num">${wonM(st.salesAvg)}</td><td class="num">${wonM(st.salesMed)}</td><td class="num">${wonM(st.monthlyMed)}</td>
    <td class="num">${pct(st.rateAvg)}</td><td class="num"><b>${pct(st.rateMed)}</b></td><td class="num">${st.rateQ1===null?"—":`${pct(st.rateQ1)} ~ ${pct(st.rateQ3)}`}</td><td class="num">${pct(st.rateWeighted)}</td></tr>`;
}
function statsTable(){
  const base=statsBase();
  const group=analysisState.group;
  const byKey={};
  base.forEach(m=>{ const k=tenureKey(m,year,group); if(k!=="future") (byKey[k] ||= []).push(m); });
  const keys=tenureOptions(group).filter(k=>byKey[k]?.length || (group==="band"&&k!=="none"));
  const rows=keys.map(k=>statsRow(tenureLabel(k,group),statsOf(byKey[k]||[]),k)).join("");
  return `<div class="scroll"><table class="admintable stattable"><thead><tr><th>연차</th><th class="num">회원 수</th><th class="num">매출 평균</th><th class="num">매출 중앙값</th><th class="num">월평균 매출 (중앙값)</th><th class="num">소득률 평균</th><th class="num">소득률 중앙값</th><th class="num">소득률 중간 50%</th><th class="num">전체 합산 소득률</th></tr></thead>
    <tbody>${statsRow("전체",statsOf(base.filter(m=>tenureKey(m,year,group)!=="future")),null)}${rows}</tbody></table></div>`;
}
function refreshAnalysis(){
  const list=analysisRowsData();
  document.querySelector("#analysisRows").innerHTML=analysisRows(list);
  document.querySelector("#analysisSummary").innerHTML=analysisSummary(list);
  const stats=document.querySelector("#statsArea");
  if(stats) stats.innerHTML=statsTable();
}
function analysisPage(){
  if(!adminCache.analysis){ loadAdmin("analysis"); return heading(year+"년 소득률 분석","회원 가계부를 불러와 계산하는 중입니다…"); }
  const list=analysisRowsData();
  const sel=(id,opts)=>`<select data-analysis="${id}">${opts.map(([v,t])=>`<option value="${v}" ${analysisState[id]===v?"selected":""}>${t}</option>`).join("")}</select>`;
  return heading(year+"년 소득률 분석","회원들의 연간 매출·비용·소득률을 비교합니다. 연도는 오른쪽 위 귀속연도에서 바꿀 수 있습니다.",'<button class="soft" data-refresh="analysis">새로고침</button>')+
    `${adminRole==="master"?`<section class="panel"><div class="panelhead"><div><h2>${year}년 매출·소득률 통계</h2><p class="hint">연차별로 매출과 소득률의 평균·중앙값을 비교합니다. 연차 이름을 누르면 아래 목록이 그 연차 회원으로 걸러집니다.</p></div></div>
      <div class="analysisfilters"><label>연차 구분${sel("group",[["band","묶어서 (1·2·3·4~5·6~10·11년차 이상)"],["year","1년 단위"]])}</label>
      <label>통계에 넣을 회원${sel("minMonths",[["1","매출을 1개월 이상 입력"],["3","3개월 이상 입력"],["6","6개월 이상 입력"],["12","12개월 모두 입력"]])}</label></div>
      <div id="statsArea">${statsTable()}</div>
      <p class="hint">매출이 있는 회원만 넣습니다. 중앙값은 한가운데 회원의 값이라 큰 병원 한두 곳에 덜 흔들립니다. 중간 50%는 하위 25%~상위 25% 사이 범위, 전체 합산 소득률은 모든 회원의 소득 합계 ÷ 매출 합계입니다. ${analysisState.basis==="projection"?"연말 예상 기준이라 매출은 1년치 추정값입니다.":"입력한 금액 기준이라 입력한 달 수가 다르면 연 매출 비교가 어렵습니다. 월평균 매출을 함께 보세요."} 아래 목록의 계산 기준·승인된 회원만 설정을 따릅니다.</p></section>`:""}
    <section class="panel"><div class="analysisfilters">
      <label>계산 기준${sel("basis",[["entered","입력한 금액 (현재까지)"],["projection","연말 예상 (미입력 월 평균)"]])}</label>
      <label>소득률<span class="rangeinputs"><input data-analysis="min" inputmode="decimal" placeholder="예: 40" value="${safe(analysisState.min)}"><span>% 이상</span><input data-analysis="max" inputmode="decimal" placeholder="" value="${safe(analysisState.max)}"><span>% 이하</span></span></label>
      <label>정렬${sel("sort",[["rate","소득률 높은 순"],["rateAsc","소득률 낮은 순"],["sales","매출 많은 순"],["income","소득 많은 순"]])}</label>
      <label>검색<input type="search" data-analysis="q" placeholder="상호, 원장 이름" value="${safe(analysisState.q)}"></label>
      <label>연차${sel("tenure",[["all","전체"],...tenureOptions(analysisState.group).map(k=>[k,tenureLabel(k,analysisState.group)])])}</label>
      <label class="checkline"><input type="checkbox" data-analysis="approvedOnly" ${analysisState.approvedOnly?"checked":""}>승인된 회원만</label>
    </div>
    <p class="analysissummary" id="analysisSummary">${analysisSummary(list)}</p>
    <div class="scroll"><table class="admintable"><thead><tr><th>상호 · 원장</th><th class="num">입력 월</th><th class="num">매출</th><th class="num">비용</th><th class="num">소득</th><th class="tenurecell">개업 · 연차</th><th class="num">소득률</th><th>가계부</th></tr></thead><tbody id="analysisRows">${analysisRows(list)}</tbody></table></div>
    <p class="hint">회원 가계부 화면과 같은 계산식(정기결제·인건비·사대보험·감가상각·원장 보험료 추정 포함)으로 계산합니다. 소득률 = 소득 ÷ 매출. 매출이 없는 회원은 소득률 조건을 넣으면 목록에서 빠집니다. 연차는 ${year}년 기준이며 개업한 해가 1년차입니다. 이 화면을 열면 관리 기록에 남습니다.</p></section>
`;
}
async function openMember(id,email,readOnly,depOnly=false){
  setStatus("회원 가계부를 여는 중…");
  try {
    const ledger=await adminCall("admin_get_ledger",{target:id});
    joint=isObject(ledger?._joint)?ledger._joint:null;
    data=normalize(ledger);
    migrateCarry(data);
    const info=[...(adminCache.members||[]),...(adminCache.analysis||[])].find(x=>x.user_id===id);
    viewingMember={id,email,readOnly,depOnly,opened:info?.opened_on||null,back:adminTabs.includes(tab)?tab:"members"};
    tab="entry";
    month=depOnly?1:currentMonth;
    render();
    window.scrollTo(0,0);
    setStatus(readOnly?"보기 전용 · 저장되지 않음":depOnly?"감가상각 리셋 편집 중":"편집 중 · 회원 가계부에 저장");
  } catch(error){
    setStatus("관리자 모드");
    alert("회원 가계부를 열지 못했습니다. ("+error.message+")");
  }
}
async function exitMember(nextTab=viewingMember?.back||"members"){
  if(dirty || saving){
    while(saving) await new Promise(r=>setTimeout(r,100));
    await flush();
    if(dirty && !confirm("아직 저장되지 않은 편집 내용이 있습니다. 그래도 나갈까요?")) return;
  }
  dirty=false;
  viewingMember=null;
  joint=null;
  data=normalize(null);
  if(nextTab==="members") adminCache.members=null;
  if(nextTab==="logs") adminCache.logs=null;
  tab=nextTab;
  setStatus("관리자 모드");
  render();
  window.scrollTo(0,0);
}
async function deleteMember(id,confirmText,label){
  const byEmail=confirmText.includes("@");
  const what=byEmail?"회원 이메일":"상호";
  const answer=prompt(`${label||confirmText} 회원을 탈퇴시키면 계정과 가계부가 영구 삭제되며 되돌릴 수 없습니다.\n계속하려면 ${what}(${confirmText})${byEmail?"을":"를"} 그대로 입력하세요.`);
  if(answer===null) return;
  if(answer.trim().toLowerCase()!==confirmText.trim().toLowerCase()){ alert(`${what}${byEmail?"이":"가"} 일치하지 않아 취소했습니다.`); return; }
  try { await adminCall("admin_delete_member",{target:id}); alert(`${label||confirmText} 회원을 탈퇴 처리했습니다.`); }
  catch(error){ alert("탈퇴 처리에 실패했습니다. ("+error.message+")"); }
  adminCache.members=null; adminCache.logs=null;
  render();
}
async function removeAdmin(email){
  if(!confirm(`${email} 관리자를 해제할까요? 해제하면 회원 정보를 볼 수 없게 됩니다.`)) return;
  try { await adminCall("admin_remove",{old_email:email}); }
  catch(error){ alert("해제하지 못했습니다. ("+error.message+")"); }
  adminCache.admins=null; adminCache.managers=null; adminCache.logs=null;
  render();
}
async function inviteAdmin(email){
  try {
    await adminCall("admin_invite",{new_email:email});
    alert(`${email} 을(를) 관리자로 초대했습니다. 같은 이메일로 회원가입한 뒤 관리자 로그인으로 들어오도록 알려 주세요.`);
  } catch(error){ alert("초대하지 못했습니다. ("+error.message+")"); return; }
  adminCache.admins=null; adminCache.managers=null; adminCache.logs=null;
  render();
}
function toggleRecurring(i){
  const time=stamp(year,month);
  const active=recurring(year,month,i);
  if(active){
    active.end=time;
  } else {
    const row=field(year,month,"transfer",i);
    if(!row.name.trim() || numeric(row.amount)<=0){
      const input=view.querySelector(`[data-type="transfer"][data-slot="${i}"] input[data-field="${!row.name.trim()?"name":"amount"}"]`);
      input.setCustomValidity("정기결제를 시작하려면 항목명과 0원보다 큰 금액을 입력하세요.");
      input.reportValidity();
      return;
    }
    const next=data.rules.filter(rule=>rule.slot===i && rule.start>time).sort((a,b)=>a.start-b.start)[0];
    data.rules.push({slot:i,start:time,end:next?next.start-1:null,...row});
  }
  save();
  render();
  view.querySelector(`[data-rec="${i}"]`)?.focus({preventScroll:true});
}
function clearEntryRow(type,slot){
  const entries=data.entries[key(year,month)] ??= {};
  const rows=entries[type] ??= {};
  if(type==="transfer" && recurring(year,month,slot)){
    // A blank monthly override keeps the scheduled item from refilling this month.
    rows[slot]={...blank};
  } else {
    delete rows[slot];
  }
  save();
  render();
  view.querySelector(`[data-type="${type}"][data-slot="${slot}"] [data-field="name"]`)?.focus({preventScroll:true});
}
function addEntrySlot(type){
  const slot=entryCount(year,month,type);
  const entries=data.entries[key(year,month)] ??= {};
  const counts=entries.counts ??= {};
  counts[type]=slot+1;
  save();
  render();
  view.querySelector(`[data-type="${type}"][data-slot="${slot}"] [data-field="name"]`)?.focus();
}
document.addEventListener("click",event=>{
  const button=event.target.closest("button");
  if(!button) return;
  if(button.dataset.tab){
    if(viewingMember && adminTabs.includes(button.dataset.tab)){ exitMember(button.dataset.tab); return; }
    tab=button.dataset.tab;
    if(adminTabs.includes(tab)) adminCache[tab]=null;
    render();window.scrollTo(0,0);
  }
  if(button.dataset.refresh){ adminCache[button.dataset.refresh]=null; if(button.dataset.refresh==="members"){ adminCache.managers=null; adminCache.analysis=null; } render(); }
  if(button.dataset.viewMember) openMember(button.dataset.viewMember,button.dataset.email,true);
  if(button.dataset.editMember) openMember(button.dataset.editMember,button.dataset.email,false);
  if(button.dataset.editDep) openMember(button.dataset.editDep,button.dataset.email,false,true);
  if(button.dataset.deleteMember) deleteMember(button.dataset.deleteMember,button.dataset.email,button.dataset.label);
  if(button.dataset.removeAdmin) removeAdmin(button.dataset.removeAdmin);
  if(button.hasAttribute("data-exit-member")) exitMember();
  if(button.dataset.review) reviewMember(button.dataset.target,button.dataset.review);
  if(button.dataset.editProfile){ openProfileEdit(button.dataset.editProfile); return; }
  if(button.dataset.setOpened) setOpened(button.dataset.setOpened);
  if(button.hasAttribute("data-share")){ shareTaxchart(); return; }
  if(button.hasAttribute("data-test-notify")){ testNotify(button); return; }
  if(button.hasAttribute("data-dep-request")){ requestDepInput(); return; }
  if(button.dataset.depDone){ clearDepRequest(button.dataset.depDone); return; }
  if(button.dataset.jointLink){ openJointLink(button.dataset.jointLink); return; }
  if(button.dataset.jointShare){ changeJointShare(button.dataset.jointShare); return; }
  if(button.dataset.jointUnlink){ unlinkJoint(button.dataset.jointUnlink); return; }
  if(button.hasAttribute("data-share-hide")){ try { localStorage.setItem(SHARE_HIDE_KEY,"1"); } catch {} document.querySelector("#shareCard")?.remove(); return; }
  if(button.hasAttribute("data-high-rate")){ highRateOnly=!highRateOnly; memberPage=1; render(); return; }
  if(button.dataset.memberFilter){ memberStatusFilter=button.dataset.memberFilter; memberPage=1; render(); }
  if(button.dataset.adFilter){ adFilter=button.dataset.adFilter; refreshMemberList(1); return; }
  if(button.dataset.memberPage){ refreshMemberList(Number(button.dataset.memberPage)); document.querySelector(".membertable")?.scrollIntoView({block:"start"}); return; }
  if(button.dataset.statTenure!=null){ analysisState.tenure=analysisState.tenure===button.dataset.statTenure?"all":button.dataset.statTenure; render(); }
  if(button.dataset.addEntry) addEntrySlot(button.dataset.addEntry);
  if(button.dataset.costDetail) showCostDetails(+button.dataset.costDetail);
  if(button.hasAttribute("data-copy-payroll")) copyPreviousPayroll();
  if(button.hasAttribute("data-clear-payroll")) clearPayroll();
  if(button.hasAttribute("data-fill-reset")){
    const box=view.querySelector("#resetBook");
    if(box){ box.value=fmt(String(bookAtStart(year))); box.focus(); }
  }
  if(button.hasAttribute("data-apply-reset")){
    const box=view.querySelector("#resetBook");
    const book=digits(box?.value||"");
    if(book===""){ box.setCustomValidity(`${year-1}년 말 감가상각 잔액을 입력하세요.`); box.reportValidity(); return; }
    const life=view.querySelector('#resetArea [data-reset-field="life"]')?.value||"5";
    if(!confirm(`${year}년 이전에 산 자산의 자동 감가상각을 끄고,\n${year-1}년 말 잔액 ${money(numeric(book))}으로 ${year}년 1월부터 다시 계산합니다.\n\n계속할까요?`)) return;
    data.depResets[year]={book,life};
    save();
    render();
  }
  if(button.hasAttribute("data-cancel-reset")){
    if(!confirm(`${year}년 1월 리셋을 취소하고 자산별 자동 감가상각으로 되돌릴까요?`)) return;
    delete data.depResets[year];
    save();
    render();
  }
  if(button.dataset.month){month=+button.dataset.month;tab="entry";render();window.scrollTo(0,0);}
  if(button.dataset.rec!=null) toggleRecurring(+button.dataset.rec);
  if(button.dataset.deleteRow) clearEntryRow(button.dataset.deleteRow,+button.dataset.slotIndex);
  if(button.hasAttribute("data-add-asset") || button.dataset.removeAsset!=null){
    const values=data.entries[key(year,month)] ??= {};
    const list=values.assets ??= [];
    let focusIndex;
    if(button.hasAttribute("data-add-asset")){
      if(!list.length) list.push(newAsset());
      list.push(newAsset());
      focusIndex=list.length-1;
    } else {
      list.splice(+button.dataset.removeAsset,1);
      if(!list.length) delete values.assets;
    }
    save();
    render();
    (focusIndex!=null ? view.querySelector(`[data-asset="${focusIndex}"] input`) : view.querySelector("[data-add-asset]"))?.focus({preventScroll:focusIndex==null});
  }
  const itemType=button.dataset.addItem || button.dataset.removeItem;
  if(itemType){
    const settings=taxRoot()[year] ??= {};
    const items=settings[itemType+"Items"] ??= extraItems(settings,itemType);
    const adding=Boolean(button.dataset.addItem);
    const index=adding?items.length:+button.dataset.index;
    if(adding) items.push({...blank});
    else items.splice(index,1);
    save();
    render();
    const focus=adding
      ? view.querySelector(`[data-item-type="${itemType}"][data-item-index="${index}"] input`)
      : view.querySelector(`[data-add-item="${itemType}"]`);
    focus?.focus();
  }
});
function refreshEntryTotals(){
  const ledger=yearLedger(year);
  document.querySelector("#monthMetrics").innerHTML=metrics(ledger.rows[month-1]);
  document.querySelector("#ownerResult").innerHTML=ownerBreakdown(ledger);
  refreshVat();
}
// 매출·카드·계좌이체 입력칸: 위/아래 화살표로 위아래 칸, 왼쪽/오른쪽 화살표로 항목명↔금액 이동
view.addEventListener("keydown",event=>{
  const input=event.target;
  if(input.tagName!=="INPUT" || !input.dataset.field || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const key=event.key;
  if(!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].includes(key)) return;
  const fieldName=input.dataset.field;
  let target=null;
  if(key==="ArrowUp" || key==="ArrowDown"){
    const cells=[...view.querySelectorAll(`.entryrow input[data-field="${fieldName}"]`)];
    target=cells[cells.indexOf(input)+(key==="ArrowUp"?-1:1)];
  } else {
    const {selectionStart:start,selectionEnd:end,value}=input;
    const whole=start===0 && end===value.length;
    const atEdge=key==="ArrowLeft" ? (whole || end===0) : (whole || start===value.length);
    if(!atEdge) return;
    const row=[...input.closest(".entryrow").querySelectorAll("input[data-field]")];
    target=row[row.indexOf(input)+(key==="ArrowLeft"?-1:1)];
  }
  if(!target) return;
  event.preventDefault();
  target.focus();
  target.select();
});
view.addEventListener("input",event=>{
  const input=event.target;
  if(input.dataset.analysis && input.tagName==="INPUT" && input.type!=="checkbox"){
    const id=input.dataset.analysis;
    analysisState[id]=id==="q"?input.value:input.value.replace(/[^0-9.\-]/g,"");
    if(id!=="q") input.value=analysisState[id];
    refreshAnalysis();
    return;
  }
  if(input.hasAttribute("data-member-search")){
    memberFilter=input.value;
    refreshMemberList(1);
    return;
  }
  if(input.dataset.vat){
    const id=input.dataset.vat;
    if(id==="on"){ data.vat.on=input.checked; save(); render(); view.querySelector('[data-vat="on"]').focus({preventScroll:true}); return; }
    const set=vatYear(year);
    if(id==="noFiling"){ set.noFiling=input.checked; save(); render(); view.querySelector('[data-vat="noFiling"]')?.focus({preventScroll:true}); return; }
    set[id]=digits(input.value); input.value=fmt(set[id]);
    save(); refreshEntryTotals(); return;
  }
  if(input.dataset.field){
    const entryRow=input.closest(".entryrow");
    const clearButton=entryRow.querySelector("[data-delete-row]");
    input.setCustomValidity("");
    const {type,slot}=entryRow.dataset;
    const values=data.entries[key(year,month)] ??= {};
    const slots=values[type] ??= {};
    const row=slots[slot] ??= {};
    const isMoney=input.dataset.field==="amount";
    row[input.dataset.field]=isMoney?digits(input.value):input.value;
    if(isMoney) input.value=fmt(row.amount);
    if(clearButton){
      const displayed=field(year,month,type,+slot);
      clearButton.disabled=!displayed.name&&!displayed.amount;
    }
    save();
    refreshEntryTotals();
  }
  if(input.id==="resetBook"){
    input.setCustomValidity("");
    input.value=fmt(digits(input.value));
    return;
  }
  if(input.dataset.resetField && data.depResets[year]){
    const f=input.dataset.resetField;
    data.depResets[year][f]=f==="book"?digits(input.value):input.value;
    if(f==="book") input.value=fmt(data.depResets[year].book);
    if(String(data.depResets[year].book)===""){ data.depResets[year].book="0"; }
    document.querySelector("#resetPlan").textContent=resetPlanText(year);
    save();
    refreshEntryTotals();
    document.querySelector("#assetSummary").innerHTML=assetSummary();
    return;
  }
  if(input.dataset.assetField){
    const row=input.closest(".assetrow");
    const index=+row.dataset.asset;
    const values=data.entries[key(year,month)] ??= {};
    const list=values.assets ??= [];
    while(list.length<=index) list.push(newAsset());
    const asset=list[index];
    const fieldName=input.dataset.assetField;
    asset[fieldName]=fieldName==="amount"?digits(input.value):input.value;
    if(fieldName==="amount") input.value=fmt(asset.amount);
    row.querySelector(".asset-plan").textContent=assetPlan(asset);
    row.querySelector("[data-remove-asset]").disabled=false;
    save();
    refreshEntryTotals();
    document.querySelector("#assetSummary").innerHTML=assetSummary();
  }
  if(input.hasAttribute("data-asset-open")){
    const k=key(year,month);
    const values=data.entries[k];
    if(!input.checked && values?.assets?.length){
      if(!confirm(`${month}월에 입력한 감가상각 자산을 모두 삭제할까요?`)){ input.checked=true; return; }
      delete values.assets;
      assetOpen.delete(k);
      save();
      render();
      view.querySelector("[data-asset-open]")?.focus({preventScroll:true});
      return;
    }
    if(input.checked) assetOpen.add(k); else assetOpen.delete(k);
    view.querySelectorAll(".assets .assetfields,[data-add-asset]").forEach(el=>{ el.hidden=!input.checked; });
    if(input.checked) view.querySelector(".assets .assetrow input")?.focus();
    return;
  }
  if(input.hasAttribute("data-payroll-high")){
    const values=data.entries[key(year,month)] ??= {};
    const payroll=values.payroll ??= {};
    payroll.highOn=input.checked?"1":"";
    view.querySelector(".highfields").hidden=!input.checked;
    save();
    refreshEntryTotals();
    document.querySelector("#payrollResult").innerHTML=payrollBreakdown(payroll);
    if(input.checked) view.querySelector('[data-payroll="highCount"]')?.focus();
    return;
  }
  if(input.dataset.payroll){
    const values=data.entries[key(year,month)] ??= {};
    const payroll=values.payroll ??= {};
    const id=input.dataset.payroll;
    payroll[id]=digits(input.value);
    input.value=fmt(payroll[id]);
    save();
    refreshEntryTotals();
    document.querySelector("#payrollResult").innerHTML=payrollBreakdown(payroll);
    const clearPayrollButton=document.querySelector("[data-clear-payroll]");
    if(clearPayrollButton) clearPayrollButton.disabled=!(payroll.gross || payroll.net);
  }
  if(input.dataset.itemField){
    const {itemType,itemIndex}=input.closest(".taxitem").dataset;
    const settings=taxRoot()[year] ??= {};
    const items=settings[itemType+"Items"] ??= extraItems(settings,itemType);
    const isMoney=input.dataset.itemField==="amount";
    items[itemIndex][input.dataset.itemField]=isMoney?digits(input.value):input.value;
    if(isMoney) input.value=fmt(items[itemIndex].amount);
    save();
    document.querySelector("#taxResult").innerHTML=taxOutput();
  }
  if(input.dataset.tax && input.tagName==="INPUT"){
    const settings=taxRoot()[year] ??= {};
    const amount=digits(input.value);
    settings[input.dataset.tax]=amount;
    input.value=fmt(amount);
    save();
    document.querySelector("#taxResult").innerHTML=taxOutput();
  }
});
view.addEventListener("submit",event=>{
  if(event.target.id==="otpResetForm"){
    event.preventDefault();
    const email=view.querySelector("#otpResetEmail").value.trim();
    if(!/^\S+@\S+\.\S+$/.test(email)){ alert("이메일 주소를 확인해 주세요."); return; }
    resetOtp(email);
    return;
  }
  if(event.target.id!=="inviteForm") return;
  event.preventDefault();
  const email=view.querySelector("#inviteEmail").value.trim();
  if(!/^\S+@\S+\.\S+$/.test(email)){ alert("이메일 주소를 확인해 주세요."); return; }
  inviteAdmin(email);
});
view.addEventListener("change",event=>{
  const input=event.target;
  if(input.dataset.assign){ assignManager(input.dataset.assign,input.value); return; }
  if(input.hasAttribute("data-usage-days")){ usageState.days=input.value; adminCache.usage=null; render(); return; }
  if(input.hasAttribute("data-manager-filter")){ managerFilter=input.value; refreshMemberList(1); return; }
  if(input.dataset.analysis && (input.tagName==="SELECT" || input.type==="checkbox")){
    analysisState[input.dataset.analysis]=input.type==="checkbox"?input.checked:input.value;
    if(input.dataset.analysis==="basis") analysisMemo.key=null;
    if(input.dataset.analysis==="group"){ analysisState.tenure="all"; render(); return; }
    if(input.dataset.analysis==="basis"){ render(); return; }
    refreshAnalysis();
    return;
  }
  if(input.tagName!=="SELECT" || !input.dataset.tax) return;
  const settings=taxRoot()[year] ??= {};
  if(input.dataset.tax==="cutoff" && input.value==="") delete settings.cutoff;
  else settings[input.dataset.tax]=input.value;
  const cutoff=view.querySelector('[data-tax="cutoff"]');
  cutoff.disabled=settings.mode==="entered";
  save();
  document.querySelector("#taxResult").innerHTML=taxOutput();
});
function setStatus(message){
  document.querySelector("#storage").textContent = message;
}
// ---------- 회원가입 · 로그인 ----------
const config = window.LEDGER_CONFIG || {};
const db = window.supabase && config.supabaseUrl && config.supabaseKey
  ? window.supabase.createClient(config.supabaseUrl, config.supabaseKey)
  : null;
const authForm = document.querySelector("#authForm");
const authEmail = document.querySelector("#authEmail");
const authPassword = document.querySelector("#authPassword");
const authMessage = document.querySelector("#authMessage");
const authSubmit = document.querySelector("#authSubmit");
const toggleMode = document.querySelector("#toggleMode");
const forgot = document.querySelector("#forgot");
const pageAddress = location.origin + location.pathname;
const authModes = {
  login:{title:"로그인",hint:"내 차트를 보려면 로그인하세요.",button:"로그인",email:true,password:true,toggle:"처음이신가요? 회원가입",next:"signup",forgot:true},
  signup:{title:"회원가입",hint:"이메일과 비밀번호(영문과 숫자를 섞어 8자 이상)로 가입하세요.",button:"가입하기",email:true,password:true,toggle:"이미 계정이 있나요? 로그인",next:"login",forgot:false},
  reset:{title:"비밀번호 재설정",hint:"가입한 이메일로 재설정 링크를 보내 드립니다.",button:"재설정 메일 보내기",email:true,password:false,toggle:"로그인으로 돌아가기",next:"login",forgot:false},
  admin:{title:"관리자 로그인",hint:"관리자 권한이 있는 계정으로 로그인하세요.",button:"관리자 로그인",email:true,password:true,toggle:"일반 로그인으로 돌아가기",next:"login",forgot:true},
  newpass:{title:"새 비밀번호 설정",hint:"새 비밀번호를 입력하세요. (영문과 숫자를 섞어 8자 이상)",button:"비밀번호 변경",email:false,password:true,toggle:"",next:"login",forgot:false}
};
// ---------- 약관·개인정보 동의 ----------
// 약관이나 방침을 다시 바꿔 새로 동의를 받아야 하면 버전(적용일)을 바꾼다. supabase의 save_consent도 같은 버전이어야 한다.
const POLICY_VERSION = "2027-01-06";
const newRules = () => Date.now() >= Date.parse(POLICY_VERSION + "T00:00:00+09:00");
const oldConsentItem = '<label class="consent"><input type="checkbox" data-required><span><a href="terms-20261215.html" target="_blank">이용약관</a>과 <a href="privacy-20261230.html" target="_blank">개인정보 처리방침</a>(국외 이전 포함)에 동의합니다. <em>(필수)</em></span></label>';
const adsDetails = `<ul>
    <li><b>보내는 곳</b> 세무회계포레의 한의원 담당 팀 택스닥터</li>
    <li><b>받는 내용</b> 소득률에 맞춘 절세 상담 제안, 비용 준비 안내자료, 세무 서비스 광고</li>
    <li><b>활용 정보</b> 입력하신 매출·비용과 소득률, 상호, 이름, 연락처</li>
    <li><b>보내는 방법</b> 전화, 문자, 이메일, 카카오톡</li>
    <li><b>보유 기간</b> 동의 철회 또는 회원 탈퇴 시까지</li>
    <li>동의하지 않아도 서비스를 그대로 이용할 수 있고, 동의한 뒤에도 설정 메뉴의 "상담·안내 수신 설정"에서 언제든지 끌 수 있습니다.</li>
  </ul>`;
const consentItems = (member = false) => `<label class="consent consentall"><input type="checkbox" data-all><span>전체 동의합니다<small>선택 항목까지 모두 동의합니다.</small></span></label>
  <label class="consent"><input type="checkbox" data-required><span><em>(필수)</em> <a href="terms.html" target="_blank">이용약관</a>과 <a href="privacy.html" target="_blank">개인정보 처리방침</a>(국외 이전 포함)에 동의합니다.</span></label>
  <div><label class="consent"><input type="checkbox" data-required><span><em>(필수)</em> 입력하신 정보는 택스닥터가 소득률 안내에 활용할 수 있습니다.</span></label>
  <details class="consentmore"><summary>자세히 보기</summary><ul>
    <li><b>활용하는 곳</b> 세무회계포레의 한의원 담당 팀 택스닥터</li>
    <li><b>활용 정보</b> 입력하신 매출·비용과 소득률, 상호, 이름, 연락처</li>
    <li><b>활용 목적</b> 매출·비용과 소득률 열람·분석, 서비스 화면의 소득률 안내, 문의 답변</li>
    <li><b>보유 기간</b> 회원 탈퇴 시까지</li>
    <li>아래 선택 항목에 동의하지 않으셔도 택스닥터가 매출과 소득률을 열람할 수 있습니다. 대신 상담 권유나 안내 메시지는 보내지 않습니다.</li>
    <li>${member?"동의하지 않으실 수 있습니다.":"동의하지 않으실 수 있지만, 서비스에 필요한 항목이라 가입이 어렵습니다."}</li>
  </ul></details></div>
  <div><label class="consent"><input type="checkbox" data-ads><span>(선택) 절세 관련 상담과 안내(광고성 정보 포함)를 받는 데 동의합니다.</span></label>
  <details class="consentmore"><summary>자세히 보기</summary>${adsDetails}</details></div>`;
const requiredChecked = box => [...box.querySelectorAll("[data-required]")].every(c => c.checked);
const adsChecked = box => !!box.querySelector("[data-ads]")?.checked;
// 전체 동의와 각 항목의 체크를 서로 맞춘다
document.addEventListener("change",event=>{
  const box = event.target.closest(".consentbox"), all = box?.querySelector("[data-all]");
  if(!all) return;
  const items = [...box.querySelectorAll("[data-required],[data-ads]")];
  if(event.target === all) items.forEach(c => c.checked = all.checked);
  else all.checked = items.every(c => c.checked);
});
async function saveConsent(ads){
  const {error} = await db.rpc("save_consent",{policy_version:POLICY_VERSION,ads});
  if(error) throw error;
}
// 로그인한 회원의 동의 기록 확인. 가입할 때 동의했으면 그대로 기록하고, 기존 회원에게는 동의 창을 띄운다.
// 확인할 수 없으면(서버 오류, SQL 실행 전) 아무것도 막지 않는다.
async function checkConsent(account){
  if(!newRules()) return;
  try {
    const {data:mine,error} = await withTimeout(db.rpc("my_consent"));
    if(error || user?.id !== account.id || mine?.version === POLICY_VERSION) return;
    const signup = account.user_metadata?.consent;
    if(signup?.version === POLICY_VERSION) await saveConsent(signup.ads === true);
    else await openConsentDialog();
  } catch {}
}
// 처리 결과 안내: 보낸 사람, 날짜, 처리 내용 (정보통신망법 제50조 제7항)
const adsResult = (ads, at) => `${new Date(at || Date.now()).toLocaleDateString("ko-KR",{timeZone:"Asia/Seoul",year:"numeric",month:"long",day:"numeric"})} 세무회계포레의 절세 상담·안내(광고성 정보 포함) 수신 ${ads?"동의":"거부"} 처리됨`;
function consentDialog(html){
  document.querySelector("#consentDialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "consentDialog";
  dialog.className = "pwdialog consentdialog";
  dialog.setAttribute("aria-labelledby","consentTitle");
  dialog.innerHTML = html;
  document.body.append(dialog);
  dialog.querySelector(".soft").addEventListener("click",()=>dialog.close());
  return dialog;
}
// 기존 회원 동의 창. 창이 닫히면 끝난다.
function openConsentDialog(){
  const dialog = consentDialog(`<form novalidate><h2 id="consentTitle">이용약관이 바뀌었습니다</h2>
    <p class="hint">2027년 1월 6일부터 서비스 운영자가 세무회계포레로 바뀌고, 새 이용약관과 개인정보 처리방침이 적용됩니다. 내용을 확인하고 동의해 주세요.</p>
    <div class="consentbox">${consentItems(true)}</div>
    <p class="auth-message" role="alert"></p>
    <div class="pwbuttons"><button type="button" class="soft">나중에</button><button type="submit" class="primary">동의하고 계속</button></div></form>`);
  const message = dialog.querySelector(".auth-message");
  dialog.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!requiredChecked(dialog)){ message.textContent = "(필수) 항목에 모두 동의해 주세요."; return; }
    const button = dialog.querySelector(".primary"), ads = adsChecked(dialog);
    button.disabled = true;
    try { await saveConsent(ads); dialog.close(); if(ads) alert(adsResult(true)); }
    catch(error){ button.disabled = false; message.textContent = "저장하지 못했습니다. ("+error.message+")"; }
  });
  dialog.showModal();
  return new Promise(done=>{ dialog.addEventListener("close",()=>{ dialog.remove(); done(); }); });
}
// 선택 동의를 언제든 켜고 끄는 창
async function openAdsDialog(){
  let mine = null;
  try {
    const {data:result,error} = await withTimeout(db.rpc("my_consent"));
    if(error) throw error;
    mine = result;
  } catch { alert("설정을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요."); return; }
  const on = mine?.ads === true;
  const dialog = consentDialog(`<form novalidate><h2 id="consentTitle">상담·안내 수신 설정</h2>
    <p class="hint">절세 관련 상담과 안내(광고성 정보 포함)를 <b>${on?"받고 있습니다":"받지 않고 있습니다"}</b>.${mine?.ads_at?"<br>"+adsResult(on,mine.ads_at):""}</p>
    <div class="consentmore open">${adsDetails}</div>
    <p class="auth-message" role="alert"></p>
    <div class="pwbuttons"><button type="button" class="soft">닫기</button><button type="submit" class="primary">${on?"그만 받기":"동의하고 받기"}</button></div></form>`);
  dialog.addEventListener("close",()=>dialog.remove());
  dialog.addEventListener("submit",async event=>{
    event.preventDefault();
    const button = dialog.querySelector(".primary");
    button.disabled = true;
    try {
      const {error} = await db.rpc("save_ad_consent",{ads:!on});
      if(error) throw error;
      dialog.close(); alert(adsResult(!on));
    } catch(error){ button.disabled = false; dialog.querySelector(".auth-message").textContent = "저장하지 못했습니다. ("+error.message+")"; }
  });
  dialog.showModal();
}
document.querySelector("#adsSettings").hidden = !newRules();
document.querySelector("#adsSettings").addEventListener("click",openAdsDialog);
// 적용일 전까지 변경 예고 (로그인 화면과 서비스 화면 맨 위)
if(!newRules()){
  const notice = document.querySelector("#policyNotice");
  notice.innerHTML = '<b>안내</b> 2027년 1월 6일부터 <a href="terms.html" target="_blank">이용약관</a>과 <a href="privacy.html" target="_blank">개인정보 처리방침</a>이 바뀝니다.';
  notice.hidden = false;
}
let authMode = "login";
let recovering = /type=recovery/.test(location.hash + location.search);
function setAuthMode(mode, message = ""){
  authMode = mode;
  const m = authModes[mode];
  document.querySelector("#authTitle").textContent = m.title;
  document.querySelector("#authHint").textContent = m.hint;
  document.querySelector("#emailField").hidden = !m.email;
  document.querySelector("#passwordField").hidden = !m.password;
  const consentField = document.querySelector("#consentField");
  consentField.hidden = mode !== "signup";
  if(mode === "signup") consentField.innerHTML = newRules() ? consentItems() : oldConsentItem;
  document.querySelector("#authForm").classList.toggle("adminform", mode === "admin");
  document.querySelector("#adminLogin").hidden = mode === "admin";
  authPassword.autocomplete = mode === "login" ? "current-password" : "new-password";
  authSubmit.textContent = m.button;
  toggleMode.textContent = m.toggle;
  toggleMode.hidden = !m.toggle;
  forgot.hidden = !m.forgot;
  showAuthMessage(message);
}
function showAuthMessage(message, ok = false){
  authMessage.textContent = message;
  authMessage.classList.toggle("ok", ok);
  showResend(false);
}
function showResend(show){
  const b = document.querySelector("#resendConfirm");
  if(b) b.hidden = !show;
}
document.querySelector("#resendConfirm").addEventListener("click",async()=>{
  const email = authEmail.value.trim();
  if(!/^\S+@\S+\.\S+$/.test(email)) return showAuthMessage("이메일 주소를 확인해 주세요.");
  const b = document.querySelector("#resendConfirm");
  b.disabled = true;
  try {
    const {error} = await db.auth.resend({type:"signup",email,options:{emailRedirectTo:pageAddress,captchaToken:await captchaToken("authCaptcha")}});
    if(error) throw error;
    showAuthMessage("확인 메일을 다시 보냈습니다. 몇 분 안에 오지 않으면 스팸함을 확인해 주세요. (다시 보내기는 1분에 한 번 가능합니다)", true);
  } catch(error){
    showAuthMessage(koreanError(error));
    showResend(true);
  } finally {
    setTimeout(()=>{ b.disabled = false; }, 60000);
  }
});
// ---------- 자동가입 방지 (Cloudflare Turnstile) ----------
// config.js에 turnstileSiteKey를 넣으면 켜집니다. 비어 있으면 아무것도 하지 않습니다.
const captchaKey = String(config.turnstileSiteKey || "").trim();
let turnstileLoading = null;
function loadTurnstile(){
  if(window.turnstile) return Promise.resolve(window.turnstile);
  return turnstileLoading ??= new Promise((resolve,reject)=>{
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = ()=>resolve(window.turnstile);
    script.onerror = ()=>{ turnstileLoading = null; reject(new Error("captcha load failed")); };
    document.head.append(script);
  });
}
const captchaWidgets = {};
// 로그인·가입 등 요청 직전에 호출: 확인 토큰을 받아 돌려줌 (토큰은 한 번만 쓸 수 있음)
async function captchaToken(boxId){
  if(!captchaKey) return undefined;
  if(boxId === "authCaptcha") earlyCaptcha = null;    // 같은 칸에서 새로 확인하면 미리 받아 둔 것은 못 쓴다
  const ts = await loadTurnstile();
  const box = document.getElementById(boxId);
  box.hidden = false;
  const token = new Promise((resolve,reject)=>{
    box._done = resolve;
    box._fail = ()=>reject(new Error("captcha failed"));
  });
  if(captchaWidgets[boxId] === undefined){
    captchaWidgets[boxId] = ts.render(box,{
      sitekey: captchaKey, language: "ko", execution: "execute", appearance: "interaction-only",
      callback: t=>box._done?.(t),
      "error-callback": ()=>box._fail?.(),
      "expired-callback": ()=>ts.reset(captchaWidgets[boxId])
    });
  } else ts.reset(captchaWidgets[boxId]);
  ts.execute(captchaWidgets[boxId]);
  return withTimeout(token, 120000);
}
// 로그인 버튼을 누른 뒤 기다리지 않도록, 로그인 칸을 쓰기 시작할 때 확인을 미리 받아 둔다
let earlyCaptcha = null;    // {token: Promise, at: 받은 시각}
const EARLY_CAPTCHA_LIMIT = 4*60*1000;    // 토큰은 5분 동안만 쓸 수 있다
function prepareLoginCaptcha(){
  if(!captchaKey || !db || authSubmit.disabled || (authMode !== "login" && authMode !== "admin")) return;
  if(earlyCaptcha && !(earlyCaptcha.at && Date.now()-earlyCaptcha.at > EARLY_CAPTCHA_LIMIT)) return;
  const early = {token:captchaToken("authCaptcha"),at:0};
  earlyCaptcha = early;
  early.token.then(()=>{ early.at = Date.now(); },()=>{ if(earlyCaptcha === early) earlyCaptcha = null; });
}
// 미리 받아 둔 확인이 있으면 한 번만 쓰고, 없거나 오래됐으면 새로 받는다
async function loginCaptcha(){
  const early = earlyCaptcha;
  earlyCaptcha = null;
  if(early){
    try {
      const token = await early.token;
      if(Date.now()-early.at < EARLY_CAPTCHA_LIMIT) return {token,early:true};
    } catch {}
  }
  return {token:await captchaToken("authCaptcha"),early:false};
}
async function signInWithCaptcha(email,password){
  const captcha = await loginCaptcha();
  const result = await db.auth.signInWithPassword({email,password,options:{captchaToken:captcha.token}});
  // 미리 받은 확인을 서버가 받아 주지 않으면 새로 받아 한 번만 다시 시도
  if(captcha.early && /captcha/i.test(String(result.error?.message || ""))) return db.auth.signInWithPassword({email,password,options:{captchaToken:await captchaToken("authCaptcha")}});
  return result;
}
function koreanError(error){
  const text = String(error?.message || error || "");
  if(/captcha/i.test(text)) return "자동가입 방지 확인을 마치지 못했습니다. 잠시 후 다시 시도하거나 새로고침해 주세요.";
  if(/invalid login credentials/i.test(text)) return "이메일 또는 비밀번호가 맞지 않습니다.";
  if(/email not confirmed/i.test(text)) return "가입 확인 메일의 링크를 먼저 눌러 주세요. 메일을 못 받았다면 아래 버튼으로 다시 보낼 수 있습니다.";
  if(/already registered|already been registered|already exists/i.test(text)) return "이미 가입된 이메일입니다. 로그인해 주세요.";
  if(/rate limit|too many|security purposes/i.test(text)) return "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.";
  if(/pwned|leaked|compromised|known to be weak|easy to guess/i.test(text)) return "이 비밀번호는 다른 곳에서 유출된 적이 있어 사용할 수 없습니다. 다른 비밀번호로 정해 주세요.";
  if(/password/i.test(text) && /(short|least|weak)/i.test(text)) return "비밀번호를 영문과 숫자를 섞어 8자 이상으로 정해 주세요.";
  if(/fetch|network|failed to/i.test(text)) return "서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.";
  return "문제가 생겼습니다. (" + text + ")";
}
toggleMode.addEventListener("click",()=>setAuthMode(authModes[authMode].next));
forgot.addEventListener("click",()=>setAuthMode("reset"));
document.querySelector("#adminLogin").addEventListener("click",()=>{ setAuthMode("admin"); authEmail.focus(); });
// 알림 메일의 '관리자 화면에서 승인하기' 링크(?admin)로 들어오면 관리자 로그인으로 시작
if(/[?&]admin(=|&|$)/.test(location.search)){
  setAuthMode("admin");
  try { history.replaceState(null, "", location.pathname + location.hash); } catch {}
}
authForm.addEventListener("focusin",prepareLoginCaptcha);
authForm.addEventListener("input",prepareLoginCaptcha);
authForm.addEventListener("submit",async event=>{
  event.preventDefault();
  signedOutNotice = "";
  signedOutError = "";
  signedOutWarning = "";
  if(!db) return showAuthMessage("서버 연결 설정이 아직 끝나지 않았습니다.");
  const email = authEmail.value.trim();
  const password = authPassword.value;
  const m = authModes[authMode];
  if(m.email && !/^\S+@\S+\.\S+$/.test(email)) return showAuthMessage("이메일 주소를 확인해 주세요.");
  if(m.password && password.length < 8) return showAuthMessage("비밀번호는 8자 이상이어야 합니다.");
  if((authMode === "signup" || authMode === "newpass") && !(/[A-Za-z]/.test(password) && /\d/.test(password))) return showAuthMessage("비밀번호에 영문과 숫자를 모두 넣어 주세요.");
  const consentField = document.querySelector("#consentField");
  if(authMode === "signup" && !requiredChecked(consentField)) return showAuthMessage("(필수) 항목에 모두 동의해 주세요.");
  const consentData = authMode === "signup" && newRules() ? {consent:{version:POLICY_VERSION,ads:adsChecked(consentField)}} : undefined;
  authSubmit.disabled = true;
  showAuthMessage("처리 중…", true);
  try {
    if(authMode === "login" || authMode === "admin"){
      try { sessionStorage.setItem(adminFlag, authMode === "admin" ? "1" : ""); } catch {}
      claimPending = true;
      const {error} = await signInWithCaptcha(email,password);
      if(error) throw error;
      showAuthMessage("로그인하는 중…", true);
    } else if(authMode === "signup"){
      const {data:result,error} = await db.auth.signUp({email,password,options:{emailRedirectTo:pageAddress,captchaToken:await captchaToken("authCaptcha"),data:consentData}});
      if(error) throw error;
      if(result.user && Array.isArray(result.user.identities) && result.user.identities.length === 0){
        // 이미 인증까지 끝난 이메일: Supabase는 메일을 보내지 않는다
        // 가입 여부를 남이 알아낼 수 없도록, 새 가입과 같은 문구를 보여 줌
        setAuthMode("login");
        authEmail.value = email;
        showAuthMessage("확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 로그인해 주세요. 이미 가입하셨다면 메일이 가지 않으니 바로 로그인하거나 '비밀번호를 잊으셨나요?'를 이용해 주세요.", true);
      } else if(!result.session){
        setAuthMode("login");
        authEmail.value = email;
        showAuthMessage("확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 로그인해 주세요. 메일이 안 보이면 스팸함도 확인해 주세요." + (consentData?.consent.ads ? " (" + adsResult(true) + ")" : ""), true);
        showResend(true);
      }
    } else if(authMode === "reset"){
      const {error} = await db.auth.resetPasswordForEmail(email,{redirectTo:pageAddress,captchaToken:await captchaToken("authCaptcha")});
      if(error) throw error;
      showAuthMessage("가입된 이메일이라면 재설정 링크가 발송됩니다. 메일함을 확인해 주세요.", true);
    } else if(authMode === "newpass"){
      const {data:result,error} = await db.auth.updateUser({password});
      if(error) throw error;
      recovering = false;
      claimPending = true;
      history.replaceState(null,"",pageAddress);
      authPassword.value = "";
      await enterApp(result.user);
    }
  } catch(error) {
    showAuthMessage(koreanError(error));
    if(/email not confirmed/i.test(String(error?.message||""))) showResend(true);
  } finally {
    authSubmit.disabled = false;
  }
});
// ---------- 한 기기만 로그인 · 자동 로그아웃 ----------
// 로그인 폼이나 메일 링크로 막 들어온 경우에만 이 기기를 "현재 기기"로 등록한다.
let claimPending = /access_token=|[?&]code=/.test(location.hash + location.search);
// 서버 응답이 오지 않으면 무한정 기다리지 않는다
function withTimeout(promise, ms = 15000){
  return Promise.race([promise, new Promise((_,reject)=>setTimeout(()=>reject(new Error("timeout")), ms))]);
}
let enterSeq = 0;
function enterStalled(seq){
  if(seq !== enterSeq) return;
  user = null;
  document.body.classList.remove("gated");
  document.body.classList.add("signed-out");
  showAuthMessage("서버 응답이 늦어 로그인을 마치지 못했습니다. 다른 창이나 탭에 택스차트가 열려 있다면 닫고, 다시 로그인해 주세요.");
}
async function claimSession(){
  try {
    const {error} = await withTimeout(db.rpc("claim_session"));
    if(error){
      if(error.hint === "partner_active" || /사용 중입니다/.test(error.message || "")) return error.message;
      return;
    }
    db.auth.signOut({scope:"others"}).catch(()=>{});   // 다른 기기의 로그인 유지 토큰을 끊는다 (결과는 기다리지 않음)
  } catch {}
}
async function stillCurrentSession(){
  try {
    const {data:current,error} = await withTimeout(db.rpc("is_current_session"));
    return error ? true : current !== false;    // 확인할 수 없으면 막지 않는다
  } catch { return true; }
}
let signedOutWarning = "";
async function forceLogout(message){
  if(!user) return;
  clearTimeout(saveTimer);
  dirty = false;
  signedOutNotice = "";
  signedOutError = "";
  signedOutWarning = message;
  try { document.querySelector("#pwDialog").close(); } catch {}
  try { document.querySelector("#wdDialog").close(); } catch {}
  try { await withTimeout(db.rpc("release_session"), 3000); } catch {}
  await db.auth.signOut({scope:"local"});      // 이 기기만 로그아웃 (새로 로그인한 기기는 유지)
  leaveApp();
}
function sessionLostMessage(){
  return joint
    ? "공동명의 원장님이 로그인했거나 다른 기기에서 로그인되어 이 기기에서는 로그아웃되었습니다. 공동명의 장부는 한 번에 한 분만 쓸 수 있습니다."
    : "다른 기기에서 로그인되어 이 기기에서는 로그아웃되었습니다.";
}
async function checkSession(){
  if(!user || !db) return;
  if(!(await stillCurrentSession())){ forceLogout(sessionLostMessage()); return; }
  // 공동명의: 최근 5분 안에 쓰고 있으면 '사용 중'으로 알림 (상대 원장 로그인 차단용)
  if(joint && !adminRole && Date.now()-lastActivity < 5*60*1000){
    try { await withTimeout(db.rpc("session_heartbeat"), 8000); } catch {}
  }
}
const IDLE_LIMIT = 30*60*1000;
let lastActivity = Date.now();
["pointerdown","keydown","wheel","touchstart","scroll","mousemove"].forEach(name=>
  window.addEventListener(name,()=>{ lastActivity = Date.now(); },{passive:true,capture:true}));
async function checkIdle(){
  if(!user || Date.now()-lastActivity < IDLE_LIMIT) return;
  if(dirty || saving){
    while(saving) await new Promise(r=>setTimeout(r,100));
    await flush();
  }
  forceLogout("30분 동안 사용하지 않아 자동으로 로그아웃되었습니다. 다시 로그인해 주세요.");
}
setInterval(()=>{ checkIdle(); checkSession(); },30000);
document.addEventListener("visibilitychange",()=>{ if(!document.hidden){ checkIdle(); checkSession(); } });
window.addEventListener("focus",()=>{ checkIdle(); checkSession(); });
async function startSession(){
  lastActivity = Date.now();
  if(claimPending){
    claimPending = false;
    const blocked = await claimSession();
    if(blocked){
      await forceLogout(`${blocked}. 공동명의 장부는 동시에 입력하지 않도록 한 번에 한 분만 로그인할 수 있습니다. 그 원장님이 로그아웃하거나 3분 넘게 사용하지 않으면 로그인할 수 있습니다.`);
      return false;
    }
    return true;
  }
  if(!(await stillCurrentSession())){
    await forceLogout(sessionLostMessage());
    return false;
  }
  return true;
}
function wantsAdmin(){
  try { return sessionStorage.getItem(adminFlag) === "1"; } catch { return false; }
}
async function enterAdmin(account, sessionStarted = false){
  const seq = ++enterSeq;
  user = account;
  if(!sessionStarted && !(await startSession())) return;
  if(seq !== enterSeq) return;
  showAuthMessage("관리자 권한을 확인하는 중…", true);
  // 권한, OTP 등록 여부, 이름을 한꺼번에 묻는다
  const otpRequest = hasOtp().catch(()=>true);
  const meRequest = adminCall("admin_me").then(rows=>({me:rows?.[0] || null}),()=>({me:null,failed:true}));
  let role = null;
  try { role = await withTimeout(adminCall("admin_role")); }
  catch(error){ if(error?.message === "timeout") return enterStalled(seq); role = null; }
  if(seq !== enterSeq || user?.id !== account.id) return;
  if(role !== "master" && role !== "viewer"){
    try { sessionStorage.removeItem(adminFlag); } catch {}
    user = null;
    signedOutNotice = "";
    signedOutError = "관리자 권한이 없는 계정입니다. 일반 로그인을 이용해 주세요.";
    await db.auth.signOut({scope:"local"});
    leaveApp();
    return;
  }
  adminRole = role;
  authPassword.value = "";
  showAuthMessage("");
  if(!(await otpRequest)){ showOtpGate(account,"enroll"); return; }
  const {me,failed:meFailed} = await meRequest;
  if(user?.id !== account.id) return;
  adminName = String(me?.name || "").trim();
  // 이름을 이미 저장했는데 잠깐 못 불러온 경우에는 이름을 다시 묻지 않음
  if(!adminName && meFailed) adminName = String(account.email || "").split("@")[0];
  if(!adminName){ showAdminNameGate(account); return; }
  openAdminMode(account);
}
function openAdminMode(account){
  const role = adminRole;
  document.body.classList.remove("gated");
  gateCard.innerHTML = "";
  document.querySelector("#accountEmail").textContent = adminName;
  document.querySelector("#accountRole").textContent = roleName[role];
  document.body.classList.remove("signed-out");
  document.body.classList.add("admin-mode");
  document.querySelector("#adminNav").hidden = false;
  document.querySelectorAll("#adminNav .master-only").forEach(b=>{ b.hidden = role !== "master"; });
  document.body.classList.toggle("role-master", role === "master");
  tab = "members";
  setStatus("관리자 모드");
  render();
}
// 관리자 첫 로그인: 이름 입력
function showAdminNameGate(account){
  document.body.classList.remove("signed-out");
  document.body.classList.add("gated");
  gateCard.innerHTML=`${gateBrand}<h1>관리자 정보 입력</h1>
    <p class="hint">관리자로 처음 로그인하셨습니다. 이름을 입력해 주세요. 회원 목록의 담당자와 관리 기록에 이 이름이 표시됩니다.</p>
    <form id="adminNameForm" class="gateform" novalidate>
      <label>관리자 이름<input id="adminNameInput" maxlength="30" autocomplete="name" placeholder="예: 홍길동"></label>
      <button class="primary" type="submit">저장하고 시작하기</button>
    </form>
    <p id="gateMessage" class="auth-message" role="alert"></p>
    <div class="gatefoot"><span>${safe(account.email||"")} · ${safe(roleName[adminRole]||"")}</span><span><button type="button" class="linkbtn" data-gate="logout">로그아웃</button></span></div>`;
  gateCard.querySelector("#adminNameInput").focus();
}
async function saveAdminName(event){
  const input=gateCard.querySelector("#adminNameInput");
  const name=input.value.trim();
  if(!name) return gateMessage("이름을 입력해 주세요.");
  const button=event.target.querySelector('button[type="submit"]');
  button.disabled=true;
  gateMessage("저장하는 중…",true);
  try {
    await adminCall("admin_set_my_name",{new_name:name});
    adminName=name;
    adminCache.managers=null; adminCache.members=null; adminCache.admins=null; adminCache.logs=null;
    openAdminMode(user);
  } catch(error){
    button.disabled=false;
    gateMessage("저장하지 못했습니다. ("+error.message+")");
  }
}
async function changeAdminName(){
  const name=prompt("관리자 이름을 입력해 주세요. (회원 목록 담당자와 관리 기록에 표시됩니다)",adminName);
  if(name==null) return;
  if(!name.trim()) return alert("이름을 입력해 주세요.");
  try {
    await adminCall("admin_set_my_name",{new_name:name.trim()});
    adminName=name.trim();
    document.querySelector("#accountEmail").textContent = adminName;
    adminCache.managers=null; adminCache.members=null; adminCache.admins=null; adminCache.logs=null;
    render();
  } catch(error){ alert("이름을 바꾸지 못했습니다. ("+error.message+")"); }
}
// ---------- 가입 승인 대기 화면 ----------
const gateCard = document.querySelector("#gateCard");
let gateProfile = null;
const todayIso=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Seoul"}).format(new Date());
// 개업 예정일은 오늘부터 2년 뒤까지 입력 가능
const maxOpened=()=>{ const t=todayIso(); return (+t.slice(0,4)+2)+t.slice(4); };
function formatBizNo(value){
  const d=String(value||"").replace(/\D/g,"").slice(0,10);
  return d.length>5 ? `${d.slice(0,3)}-${d.slice(3,5)}-${d.slice(5)}` : d.length>3 ? `${d.slice(0,3)}-${d.slice(3)}` : d;
}
// 국세청 사업자등록번호 검증 규칙 (가중치 1,3,7,1,3,7,1,3,5)
function formatPhone(value){
  const d=String(value||"").replace(/\D/g,"").slice(0,11);
  if(d.startsWith("02")){
    if(d.length<=2) return d;
    if(d.length<=5) return `02-${d.slice(2)}`;
    return `02-${d.slice(2,d.length-4)}-${d.slice(-4)}`;
  }
  if(d.length<=3) return d;
  if(d.length<=7) return `${d.slice(0,3)}-${d.slice(3)}`;
  return `${d.slice(0,3)}-${d.slice(3,d.length-4)}-${d.slice(-4)}`;
}
const validPhone=value=>/^0\d{8,10}$/.test(String(value).replace(/\D/g,""));
function validBizNo(value){
  const d=String(value).replace(/\D/g,"");
  if(d.length!==10) return false;
  const w=[1,3,7,1,3,7,1,3,5];
  let sum=w.reduce((acc,weight,i)=>acc+weight*+d[i],0);
  sum+=Math.floor(+d[8]*5/10);
  return (10-sum%10)%10===+d[9];
}
const gateBrand='<div class="brand"><span class="brandmark"><img src="assets/taxdoctor-logo.jpg" alt="택스닥터 로고"></span><div><strong>택스차트</strong><small>세후소득 시뮬레이터</small></div></div>';
function gateFooter(){
  return `<div class="gatefoot"><span>${safe(user?.email||"")}</span><span><button type="button" class="linkbtn" data-gate="logout">로그아웃</button>${newRules()?'<button type="button" class="linkbtn" data-gate="ads">상담·안내 수신 설정</button>':""}<button type="button" class="linkbtn withdraw" data-gate="withdraw">회원 탈퇴</button></span></div>
    <a class="kakaobtn" href="https://pf.kakao.com/_LisPT/chat" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4C7 4 3 7.1 3 11c0 2.5 1.7 4.7 4.2 5.9l-.9 3.3c-.1.3.3.6.6.4l3.9-2.6c.4 0 .8.1 1.2.1 5 0 9-3.1 9-7S17 4 12 4z" fill="currentColor" stroke="none"/></svg>카카오톡으로 절세상담 · 문의하기</a><p class="hint gatecontact">문의: 택스닥터 석혜승원장 <a href="tel:01039275196">010-3927-5196</a></p>`;
}
function showGate(account,profile,editing=false){
  gateProfile=profile;
  document.body.classList.remove("signed-out");
  document.body.classList.add("gated");
  if(profile?.status==="pending" && !editing){
    gateCard.innerHTML=`${gateBrand}<h1>관리자 확인 중입니다</h1>
      <p class="hint">제출하신 사업장 정보를 관리자가 확인하고 있습니다. 승인되면 바로 택스차트를 이용하실 수 있어요.</p>
      <dl class="gateinfo"><div><dt>상호</dt><dd>${safe(profile.clinic_name)}</dd></div><div><dt>원장 이름</dt><dd>${safe(profile.owner_name)}</dd></div><div><dt>사업자등록번호</dt><dd>${safe(profile.business_number)}</dd></div><div><dt>전화번호</dt><dd>${safe(profile.phone||"")}</dd></div><div><dt>개업일</dt><dd>${safe(String(profile.opened_on||"").replace(/-/g,"."))}</dd></div><div><dt>제출일</dt><dd>${when(profile.submitted_at)}</dd></div></dl>
      <button class="primary" type="button" data-gate="recheck">승인 여부 확인</button>
      <button class="soft" type="button" data-gate="edit">제출한 정보 수정</button>
      <p id="gateMessage" class="auth-message" role="alert"></p>${gateFooter()}`;
    return;
  }
  const rejected=profile?.status==="rejected" && !editing;
  gateCard.innerHTML=`${gateBrand}<h1>사업장 정보 입력</h1>
    <p class="hint">택스차트는 병·의원, 한의원 원장님 전용 서비스입니다. 아래 정보를 입력해 주시면 관리자 확인 후 이용하실 수 있습니다.</p>
    ${rejected?`<div class="rejectbox"><strong>제출하신 정보가 반려되었습니다.</strong>${profile.reject_reason?`<span>사유: ${safe(profile.reject_reason)}</span>`:""}<span>정보를 확인해 다시 제출해 주세요.</span></div>`:""}
    <form id="profileForm" class="gateform" novalidate>
      <label>상호<input id="pfClinic" maxlength="100" autocomplete="organization" placeholder="예: 행복한의원" value="${safe(profile?.clinic_name||"")}"></label>
      <label>원장 이름<input id="pfOwner" maxlength="50" autocomplete="name" placeholder="예: 홍길동" value="${safe(profile?.owner_name||"")}"></label>
      <label>사업자등록번호<input id="pfBizNo" inputmode="numeric" maxlength="12" placeholder="000-00-00000" value="${safe(profile?.business_number||"")}"></label>
      <label>개업일 <span class="labelhint">사업자등록증의 개업연월일</span><input id="pfOpened" type="date" min="1950-01-01" max="${maxOpened()}" value="${safe(profile?.opened_on||"")}" aria-describedby="pfOpenedHelp"><small id="pfOpenedHelp" class="fieldhelp">하단의 사업자등록증 발급일이 아닙니다. 상단의 개업연월일을 입력해주세요. 개업 전에 사업자등록을 했다면 개업 예정일을 입력하세요.</small></label>
      <label>전화번호<input id="pfPhone" type="tel" inputmode="tel" maxlength="13" autocomplete="tel" placeholder="010-0000-0000" value="${safe(profile?.phone||"")}"></label>
      <p id="gateMessage" class="auth-message" role="alert"></p>
      <button class="primary" type="submit">제출하기</button>
      ${editing?'<button class="soft" type="button" data-gate="cancel">수정 취소</button>':""}
    </form>
    <p class="hint">입력하신 정보는 원장님 확인과 서비스 이용 관련 연락·안내에 사용됩니다. 자세한 내용은 <a href="privacy.html" target="_blank">개인정보 처리방침</a>을 확인하세요.</p>${gateFooter()}`;
}
function gateMessage(text,ok=false){
  const box=gateCard.querySelector("#gateMessage");
  if(box){ box.textContent=text; box.classList.toggle("ok",ok); }
}
async function fetchProfile(){
  const {data:profile,error}=await db.from("profiles")
    .select("clinic_name,owner_name,business_number,phone,opened_on,status,reject_reason,submitted_at")
    .eq("user_id",user.id).maybeSingle();
  if(error) throw error;
  return profile;
}
gateCard.addEventListener("input",event=>{
  if(event.target.id==="pfBizNo") event.target.value=formatBizNo(event.target.value);
  if(event.target.id==="pfPhone") event.target.value=formatPhone(event.target.value);
});
gateCard.addEventListener("submit",async event=>{
  event.preventDefault();
  if(event.target.id==="adminNameForm") return saveAdminName(event);
  if(event.target.id==="otpForm") return submitOtp(event);
  const clinic=gateCard.querySelector("#pfClinic").value.trim();
  const owner=gateCard.querySelector("#pfOwner").value.trim();
  const bizno=gateCard.querySelector("#pfBizNo").value.trim();
  const tel=gateCard.querySelector("#pfPhone").value.trim();
  const opened=gateCard.querySelector("#pfOpened").value;
  if(!clinic) return gateMessage("상호를 입력해 주세요.");
  if(!owner) return gateMessage("원장 이름을 입력해 주세요.");
  if(!validBizNo(bizno)) return gateMessage("사업자등록번호를 다시 확인해 주세요. (숫자 10자리)");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(opened) || opened>maxOpened() || opened<"1950-01-01") return gateMessage("개업일을 입력해 주세요. (사업자등록증의 개업연월일)");
  if(!validPhone(tel)) return gateMessage("전화번호를 다시 확인해 주세요. (예: 010-1234-5678)");
  const button=event.target.querySelector('button[type="submit"]');
  button.disabled=true;
  gateMessage("제출하는 중…",true);
  try {
    const {error}=await db.rpc("submit_profile",{clinic,owner,bizno,tel,opened});
    if(error) throw error;
    showGate(user,await fetchProfile());
  } catch(error){
    button.disabled=false;
    gateMessage("제출하지 못했습니다. ("+error.message+")");
  }
});
gateCard.addEventListener("click",async event=>{
  const action=event.target.closest("[data-gate]")?.dataset.gate;
  if(!action) return;
  if(action==="logout"){ await signOutHere(); leaveApp(); return; }
  if(action==="ads"){ await openAdsDialog(); return; }
  if(action==="withdraw"){ await withdrawAccount(); return; }
  if(action==="edit"){ showGate(user,gateProfile,true); return; }
  if(action==="cancel"){ showGate(user,gateProfile); return; }
  if(action==="recheck"){
    gateMessage("확인하는 중…",true);
    try {
      const profile=await fetchProfile();
      if(profile?.status==="approved"){ await loadLedger(user); return; }
      showGate(user,profile);
      if(profile?.status==="pending") gateMessage("아직 확인 중입니다. 승인되면 바로 이용하실 수 있어요.",true);
    } catch(error){ gateMessage("확인하지 못했습니다. ("+error.message+")"); }
  }
});
// ---------- 2단계 인증 (구글 OTP · TOTP) ----------
// 회원은 선택, 관리자는 필수. 서버(SQL)도 같은 규칙으로 막습니다.
const otpHelp = "휴대폰을 바꿨거나 OTP 앱을 지웠다면 택스닥터 카카오채널로 문의해 주세요. 본인 확인 후 초기화해 드립니다.";
let otpPending = null;   // 등록 중인 인증 수단 id
// OTP 확인이 필요하면 확인 화면을 띄우고 false를 돌려줌
async function otpCheck(account){
  try {
    const {data,error} = await db.auth.mfa.getAuthenticatorAssuranceLevel();
    if(error || data.currentLevel === "aal2" || data.nextLevel !== "aal2") return true;
  } catch { return true; }
  showOtpGate(account,"verify");
  return false;
}
async function hasOtp(){
  const {data,error} = await db.auth.mfa.listFactors();
  if(error) throw error;
  return (data.totp || []).some(f=>f.status === "verified");
}
// 새 인증 수단 등록 시작: QR 코드와 수동 입력용 키를 돌려줌
async function startOtpEnroll(){
  const {data:list} = await db.auth.mfa.listFactors();
  for(const f of (list?.all || []).filter(f=>f.factor_type === "totp" && f.status !== "verified")){
    try { await db.auth.mfa.unenroll({factorId:f.id}); } catch {}
  }
  const {data,error} = await db.auth.mfa.enroll({factorType:"totp",friendlyName:"택스차트 "+new Date().toISOString().slice(0,16),issuer:"택스차트"});
  if(error) throw error;
  otpPending = data.id;
  return data.totp;
}
async function verifyOtp(code,factorId){
  if(!/^\d{6}$/.test(code)) throw new Error("6자리 숫자를 입력해 주세요.");
  if(!factorId){
    const {data,error} = await db.auth.mfa.listFactors();
    if(error) throw error;
    factorId = (data.totp || []).find(f=>f.status === "verified")?.id;
    if(!factorId) throw new Error("등록된 OTP가 없습니다.");
  }
  const {error} = await db.auth.mfa.challengeAndVerify({factorId,code});
  if(error) throw new Error(/invalid|expired/i.test(error.message) ? "코드가 맞지 않습니다. 앱에 지금 표시된 6자리를 입력해 주세요." : error.message);
}
const otpShield='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>';
function otpEnrollHtml(totp,formId){
  return `<div class="otpenroll">
      <ol class="otpsteps">
        <li><b class="otpnum">1</b><div><strong>구글 OTP 앱 설치</strong><span>검색하지 말고 아래 버튼으로 공식 앱 화면을 바로 여세요. 검색 결과 맨 위의 '광고' 앱은 다른 앱입니다.</span>
          <div class="otpstores"><a class="otpstore" href="https://apps.apple.com/app/google-authenticator/id388497605" target="_blank" rel="noopener"><small>아이폰</small>App Store에서 열기</a><a class="otpstore" href="https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2" target="_blank" rel="noopener"><small>안드로이드</small>Play 스토어에서 열기</a></div>
          <dl class="otpcheck"><div><dt>앱 이름</dt><dd>Google Authenticator</dd></div><div><dt>개발자</dt><dd>Google LLC</dd></div><div><dt>가격</dt><dd>무료 (결제·구독 요구 없음)</dd></div></dl>
          <span class="otpwarn">이름이 비슷해도 개발자가 Google LLC가 아니거나, 유료 결제를 요구하면 설치하지 마세요.</span></div></li>
        <li><b class="otpnum">2</b><div><strong>QR 코드 스캔</strong><span>앱에서 <b>+</b> → <b>QR 코드 스캔</b>을 누르고 화면의 QR 코드를 비추세요.</span></div></li>
        <li><b class="otpnum">3</b><div><strong>6자리 숫자 입력</strong><span>앱에 나온 숫자를 아래 칸에 입력하세요.</span></div></li>
      </ol>
      <div class="otpqrcard"><img class="otpqr" src="${safe(totp.qr_code)}" alt="구글 OTP 등록용 QR 코드" width="168" height="168">
        <details class="otpsecret"><summary>QR 코드를 찍을 수 없나요?</summary><p>앱에서 <b>설정 키 입력</b>을 누르고 아래 키를 입력하세요.</p><code>${safe(totp.secret)}</code></details></div>
    </div>
    <form id="${formId}" class="otpcodeform" novalidate><label for="otpCode">인증 코드 6자리</label><div class="otpcoderow"><input id="otpCode" class="otpinput" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"><button class="primary" type="submit">등록하기</button></div></form>`;
}
function otpShell(title,sub,body,buttons){
  return `<div class="otpbox"><div class="otphead"><span class="otpicon">${otpShield}</span><div><h2 id="otpTitle">${title}</h2>${sub?`<p>${sub}</p>`:""}</div><button type="button" class="otpx" data-otp="close" aria-label="닫기">×</button></div>
    <div class="otpbody">${body}</div>${buttons?`<div class="otpfoot">${buttons}</div>`:""}</div>`;
}
async function showOtpGate(account,mode){
  document.body.classList.remove("signed-out");
  document.body.classList.add("gated");
  authPassword.value = "";
  showAuthMessage("");
  const foot = `<div class="gatefoot"><span>${safe(account.email||"")}</span><span><button type="button" class="linkbtn" data-gate="logout">로그아웃</button></span></div>`;
  if(mode === "verify"){
    otpPending = null;
    gateCard.innerHTML = `${gateBrand}<h1>2단계 인증</h1>
      <p class="hint">휴대폰의 <b>구글 OTP</b>(Google Authenticator) 앱에 표시된 6자리 숫자를 입력해 주세요.</p>
      <form id="otpForm" class="gateform" novalidate><label>인증 코드 6자리<input id="otpCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"></label><button class="primary" type="submit">확인</button></form>
      <p id="gateMessage" class="auth-message" role="alert"></p><p class="hint">${otpHelp}</p>${foot}`;
    gateCard.querySelector("#otpCode").focus();
    return;
  }
  gateCard.innerHTML = `${gateBrand}<h1>관리자 2단계 인증 등록</h1><p class="hint">관리자는 모든 회원의 장부를 볼 수 있어 구글 OTP 등록이 필수입니다. 한 번만 등록하면 됩니다.</p><p id="gateMessage" class="auth-message ok" role="alert">준비하는 중…</p>${foot}`;
  try {
    const totp = await startOtpEnroll();
    gateCard.innerHTML = `${gateBrand}<h1>관리자 2단계 인증 등록</h1><p class="hint">관리자는 모든 회원의 장부를 볼 수 있어 구글 OTP 등록이 필수입니다. 한 번만 등록하면 됩니다.</p>
      ${otpEnrollHtml(totp,"otpForm")}<p id="gateMessage" class="auth-message" role="alert"></p>${foot}`;
  } catch(error){ gateMessage("OTP 등록을 시작하지 못했습니다. ("+error.message+")"); }
}
async function submitOtp(event){
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  const code = gateCard.querySelector("#otpCode").value.replace(/\D/g,"");
  button.disabled = true;
  gateMessage("확인하는 중…",true);
  try {
    // 인증이 끝나면 Supabase가 로그인 상태 변경을 알리고, 그때 enterApp이 이어서 진행됨
    user = null;
    await verifyOtp(code,otpPending);
    otpPending = null;
    gateMessage("확인되었습니다. 들어가는 중…",true);
    setTimeout(async()=>{ if(!user){ const account = await currentUser(); if(account) enterApp(account); } },3000);
  } catch(error){
    gateMessage(error.message);
    button.disabled = false;
  }
}
async function currentUser(){
  const {data} = await db.auth.getUser();
  return data.user;
}
// 회원 메뉴의 '2단계 인증' (선택 사항)
async function openOtpDialog(recommend=false){
  // 권유 모드: OTP를 아직 등록하지 않은 회원에게만 띄움 (확인할 수 없으면 띄우지 않음)
  if(recommend){
    try { if(await hasOtp()) return; } catch { return; }
  }
  let dialog = document.querySelector("#otpDialog");
  if(!dialog){
    dialog = document.createElement("dialog");
    dialog.id = "otpDialog";
    dialog.className = "otpdialog";
    dialog.setAttribute("aria-labelledby","otpTitle");
    document.body.append(dialog);
    dialog.addEventListener("click",otpDialogClick);
    dialog.addEventListener("submit",otpDialogSubmit);
  }
  const title = "2단계 인증";
  dialog.innerHTML = otpShell(title,"구글 OTP","<p class=\"hint\">확인하는 중…</p>","");
  if(!dialog.open) dialog.showModal();
  try {
    if(await hasOtp()){
      dialog.innerHTML = otpShell(title,"구글 OTP",
        `<div class="otpstatus on"><span class="otpdot"></span><div><strong>사용 중</strong><span>로그인할 때마다 비밀번호와 함께 구글 OTP의 6자리 숫자를 확인합니다.</span></div></div>
        <p class="otpnote">${adminRole?"관리자 계정은 2단계 인증을 끌 수 없습니다.":"휴대폰을 바꾸게 되면 미리 끄고, 새 휴대폰에서 다시 등록하세요."}</p>
        <p id="otpMessage" class="auth-message" role="alert"></p>`,
        `${adminRole?"":'<button type="button" class="linkbtn otpoff" data-otp="off">2단계 인증 끄기</button>'}<button type="button" class="primary" data-otp="close">확인</button>`);
      return;
    }
    dialog.innerHTML = otpShell(recommend?"2단계 인증을 켜 두세요":title,recommend?"구글 OTP · 권장":"구글 OTP · 선택 사항",
      `<div class="otpstatus"><span class="otpdot"></span><div><strong>사용 안 함</strong><span>${recommend?"지금은 비밀번호만 알면 누구나 장부를 볼 수 있습니다.":"지금은 비밀번호만으로 로그인합니다."}</span></div></div>
      <ul class="otpbenefits">
        <li>비밀번호가 새어 나가도 <b>내 휴대폰 없이는</b> 로그인할 수 없어요.</li>
        <li>매출·비용 같은 장부 정보를 한 번 더 지켜 줍니다.</li>
        <li>등록은 1분이면 끝나요. 무료입니다.</li>
      </ul>`,
      '<button type="button" class="soft" data-otp="close">나중에</button><button type="button" class="primary" data-otp="start">등록 시작</button>');
  } catch(error){
    dialog.innerHTML = otpShell(title,"",`<p class="auth-message" role="alert">불러오지 못했습니다. (${safe(error.message)})</p>`,'<button type="button" class="soft" data-otp="close">닫기</button>');
  }
}
const otpMsg = (text,ok=false)=>{ const box=document.querySelector("#otpMessage"); if(box){ box.textContent=text; box.classList.toggle("ok",ok); } };
async function otpDialogClick(event){
  const dialog = event.currentTarget;
  const action = event.target.closest("[data-otp]")?.dataset.otp;
  if(action === "close"){ otpPending = null; dialog.close(); return; }
  if(action === "start"){
    try {
      const totp = await startOtpEnroll();
      dialog.innerHTML = otpShell("2단계 인증 등록","구글 OTP 앱으로 3단계만 따라 하세요",
        `${otpEnrollHtml(totp,"otpDialogForm")}<p id="otpMessage" class="auth-message" role="alert"></p><p class="otpnote">${otpHelp}</p>`,"");
      dialog.querySelector("#otpCode").focus();
    } catch(error){ alert("OTP 등록을 시작하지 못했습니다. ("+error.message+")"); }
  }
  if(action === "off"){
    if(!confirm("2단계 인증을 끌까요? 이후에는 비밀번호만으로 로그인됩니다.")) return;
    try {
      const {data,error} = await db.auth.mfa.listFactors();
      if(error) throw error;
      for(const f of data.all || []){
        const {error:e} = await db.auth.mfa.unenroll({factorId:f.id});
        if(e) throw e;
      }
      await db.auth.refreshSession();
      openOtpDialog();
    } catch(error){ otpMsg("끄지 못했습니다. 로그아웃 후 다시 로그인해서 시도해 주세요. ("+error.message+")"); }
  }
}
async function otpDialogSubmit(event){
  if(event.target.id !== "otpDialogForm") return;
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  otpMsg("확인하는 중…",true);
  try {
    await verifyOtp(event.target.querySelector("#otpCode").value.replace(/\D/g,""),otpPending);
    otpPending = null;
    openOtpDialog();
  } catch(error){ otpMsg(error.message); button.disabled = false; }
}
document.querySelector("#otpSettings")?.addEventListener("click",()=>openOtpDialog());
// 마스터: 회원·관리자의 OTP 초기화 (휴대폰 분실 등)
async function resetOtp(email){
  if(!confirm(`${email} 계정의 2단계 인증(구글 OTP)을 초기화할까요?\n본인 확인을 마친 경우에만 진행하세요.`)) return;
  try {
    const n = await adminCall("admin_reset_mfa",{target_email:email});
    alert(n ? `${email} 계정의 OTP를 초기화했습니다. 다음 로그인 때 비밀번호만으로 들어가며, 관리자라면 OTP를 새로 등록하게 됩니다.` : "이 계정에는 등록된 OTP가 없습니다.");
  } catch(error){ alert("초기화하지 못했습니다. ("+error.message+")"); return; }
  adminCache.logs = null;
}
async function enterApp(account){
  // 방금 로그인 버튼을 눌렀다면(claimPending) 이전 시도가 멈춰 있어도 처음부터 다시 진행한다
  if(user?.id === account.id && !claimPending) return;
  if(!(await otpCheck(account))) return;
  if(wantsAdmin()) return enterAdmin(account);
  const seq = ++enterSeq;
  user = account;
  // 이 기기 등록과 관리자 여부 확인을 함께 진행한다
  const sessionRequest = startSession();
  // 관리자 계정은 일반 로그인으로 들어와도 사업장 정보를 묻지 않고 관리자 모드로 연다
  let adminAs = null;
  try { adminAs = (await withTimeout(db.rpc("admin_role"), 8000))?.data ?? null; } catch {}
  if(!(await sessionRequest)) return;
  if(seq !== enterSeq || user?.id !== account.id) return;
  if(adminAs === "master" || adminAs === "viewer"){
    try { sessionStorage.setItem(adminFlag, "1"); } catch {}
    return enterAdmin(account, true);
  }
  showAuthMessage("회원 정보를 확인하는 중…", true);
  // 가계부도 함께 불러 둔다 (승인된 회원만 서버가 내준다)
  const early = {joint:fetchJoint(),ledger:fetchLedger(account.id)};
  early.joint.catch(()=>{});
  early.ledger.catch(()=>{});
  let profile = null, profileError = null;
  try {
    ({data:profile,error:profileError} = await withTimeout(db.from("profiles")
      .select("clinic_name,owner_name,business_number,phone,opened_on,status,reject_reason,submitted_at")
      .eq("user_id",account.id).maybeSingle()));
  } catch { return enterStalled(seq); }
  if(seq !== enterSeq || user?.id !== account.id) return;
  if(profileError){
    user = null;
    showAuthMessage("회원 정보를 불러오지 못했습니다. 잠시 후 다시 로그인해 주세요. (" + profileError.message + ")");
    return;
  }
  if(profile?.status !== "approved"){
    authPassword.value = "";
    showAuthMessage("");
    showGate(account,profile);
    checkConsent(account);
    return;
  }
  myProfile = profile;
  await loadLedger(account,early);
}
const fetchJoint = () => withTimeout(db.rpc("my_joint"));
const fetchLedger = owner => withTimeout(db.from("ledgers").select("data,updated_at").eq("user_id",owner).maybeSingle());
async function loadLedger(account,early){
  const seq = enterSeq;
  document.body.classList.remove("gated");
  showAuthMessage("가계부를 불러오는 중…", true);
  let row = null, error = null;
  joint = null; jointBase = null; jointSnapshot = "";
  try {
    const {data:j, error:jError} = await (early?.joint ?? fetchJoint());
    if(!jError && isObject(j) && j.owner) joint = j;
  } catch {}
  if(seq !== enterSeq) return;
  const ledgerOwner = joint ? joint.owner : account.id;
  try {
    if(early && !joint) ({data:row,error} = await early.ledger);
    // 미리 부른 것이 비었거나 실패하면 다시 확인한다 (있는 장부를 빈 장부로 덮어쓰지 않도록)
    if(!row) ({data:row,error} = await fetchLedger(ledgerOwner));
  }
  catch { return enterStalled(seq); }
  if(seq !== enterSeq) return;
  if(user?.id !== account.id) return;
  if(error){
    signedOutError = "";
    signedOutNotice = "";
    await db.auth.signOut({scope:"local"});
    leaveApp();
    showAuthMessage("가계부를 불러오지 못했습니다. 잠시 후 다시 로그인해 주세요. (" + error.message + ")");
    return;
  }
  saveBlockedNotified = false;
  if(row){
    data = normalize(row.data);
    if(joint){ jointBase = row.updated_at; jointSnapshot = JSON.stringify(data); }
    if(migrateCarry(data)) save();
  } else {
    data = normalize(null);
    save();
  }
  authPassword.value = "";
  showAuthMessage("");
  document.querySelector("#accountEmail").textContent = account.email || "";
  document.body.classList.remove("signed-out");
  tab = "entry";
  render();
  if(!dirty) setStatus("클라우드에 저장됨");
  await checkConsent(account);
  recommendOtp(account);
}
// OTP를 등록하지 않은 회원에게 로그인 후 등록을 권함 (같은 기기에서 7일에 한 번)
async function recommendOtp(account){
  const nudgeKey = "taxchart-otp-nudge-" + account.id;
  try {
    const last = +localStorage.getItem(nudgeKey) || 0;
    if(Date.now() - last < 7*24*60*60*1000) return;
  } catch { return; }
  await new Promise(r=>setTimeout(r,1200));
  if(user?.id !== account.id || document.querySelector("dialog[open]")) return;
  try { localStorage.setItem(nudgeKey, String(Date.now())); } catch {}
  openOtpDialog(true);
}
let signedOutNotice = "";
let signedOutError = "";
// 로그아웃: 서버 응답이 실패해도 이 기기의 로그인 정보는 반드시 지운다
async function signOutHere(){
  // 공동명의 상대 원장님이 바로 로그인할 수 있게 사용 중 표시를 비움
  try { if(user) await withTimeout(db.rpc("release_session"), 3000); } catch {}
  try {
    const {error} = await db.auth.signOut();
    if(error) throw error;
  } catch {
    try { await db.auth.signOut({scope:"local"}); } catch {}
  }
  try {
    Object.keys(localStorage).filter(k=>/^sb-.*-auth-token/.test(k)).forEach(k=>localStorage.removeItem(k));
  } catch {}
}
function leaveApp(){
  document.querySelector("#settingsDialog").close();
  user = null;
  joint = null; jointBase = null; jointSnapshot = "";
  adminRole = null;
  adminName = "";
  viewingMember = null;
  adminCache.members = adminCache.analysis = adminCache.admins = adminCache.managers = adminCache.logs = adminCache.usage = adminCache.consents = null;
  analysisMemo.key = analysisMemo.source = null;
  analysisMemo.rows = [];
  memberFilter = "";
  memberStatusFilter = "all"; highRateOnly = false; adFilter = "all"; memberPage = 1;
  managerFilter = "all";
  try { sessionStorage.removeItem(adminFlag); } catch {}
  document.body.classList.remove("admin-mode","role-master","viewing-member","gated");
  document.querySelector("#adminNav").hidden = true;
  document.querySelector("#consentDialog")?.remove();
  document.querySelector("#accountRole").textContent = "";
  dirty = false;
  clearTimeout(saveTimer);
  data = normalize(null);
  view.innerHTML = "";
  document.body.classList.add("signed-out");
  setAuthMode(signedOutError ? "admin" : "login");
  if(signedOutError) showAuthMessage(signedOutError);
  else if(signedOutWarning) showAuthMessage(signedOutWarning);
  else if(signedOutNotice) showAuthMessage(signedOutNotice, true);
}
document.querySelector("#logout").addEventListener("click",async()=>{
  if(dirty || saving){
    setStatus("저장 중…");
    while(saving) await new Promise(r=>setTimeout(r,100));
    await flush();
    if(dirty && !confirm("아직 저장되지 않은 내용이 있습니다. 그래도 로그아웃할까요?")) return;
  }
  await signOutHere();
  leaveApp();
});
// A mail link that expired or was already used comes back with an error in the address.
const linkParams = new URLSearchParams(location.hash.slice(1) + "&" + location.search.slice(1));
if(linkParams.get("error") || linkParams.get("error_code")){
  const expired = /expired|invalid/i.test((linkParams.get("error_code") || "") + (linkParams.get("error_description") || ""));
  recovering = false;
  history.replaceState(null,"",pageAddress);
  setAuthMode("login", expired
    ? "메일 링크가 만료되었거나 이미 사용되었습니다. 다시 요청해 주세요."
    : "메일 링크를 처리하지 못했습니다. 다시 시도해 주세요.");
}
// ---------- 회원 탈퇴 ----------
// '탈퇴' 입력과 비밀번호(OTP를 쓰는 계정은 OTP도)를 다시 확인한다. 서버도 최근 10분 안에 비밀번호로 로그인했는지 검사한다.
const wdDialog = document.querySelector("#wdDialog");
const wdOtpRow = document.querySelector("#wdOtpRow");
const wdMessage = text=>{ document.querySelector("#wdMessage").textContent=text; };
let wdNeedsLogin = false;   // 비밀번호는 다시 확인했지만 OTP나 기기 등록을 마치지 못한 상태
document.querySelector("#withdraw").addEventListener("click",()=>withdrawAccount());
async function withdrawAccount(){
  document.querySelector("#wdForm").reset();
  wdMessage("");
  wdNeedsLogin = false;
  wdOtpRow.hidden = true;
  wdDialog.showModal();
  document.querySelector("#wdPassword").focus();
  try { wdOtpRow.hidden = !(await hasOtp()); } catch {}
}
document.querySelector("#wdCancel").addEventListener("click",()=>wdDialog.close());
// 처리 중에는 Esc로 닫히지 않게 함
wdDialog.addEventListener("cancel",event=>{ if(document.querySelector("#wdSubmit").disabled) event.preventDefault(); });
wdDialog.addEventListener("close",()=>{
  document.querySelector("#wdForm").reset();
  if(wdNeedsLogin && user) forceLogout("탈퇴를 취소했습니다. 안전을 위해 로그아웃했으니 다시 로그인해 주세요.");
  wdNeedsLogin = false;
});
document.querySelector("#wdForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const password=document.querySelector("#wdPassword").value;
  const code=document.querySelector("#wdOtp").value.replace(/\D/g,"");
  if(!password) return wdMessage("비밀번호를 입력해 주세요.");
  if(document.querySelector("#wdWord").value.trim()!=="탈퇴") return wdMessage("확인 칸에 '탈퇴'라고 정확히 입력해 주세요.");
  const buttons=wdDialog.querySelectorAll("button");
  buttons.forEach(b=>{ b.disabled=true; });
  wdMessage("확인하는 중…");
  try {
    const needOtp = !wdOtpRow.hidden || await hasOtp();
    if(needOtp && !/^\d{6}$/.test(code)){
      wdOtpRow.hidden = false;
      throw new Error("구글 OTP 앱의 6자리 숫자를 입력해 주세요.");
    }
    // 아직 저장하지 않은 입력이 있으면 먼저 저장 (탈퇴를 취소하거나 실패해도 남도록)
    if(dirty) await flush();
    const {error:signError}=await db.auth.signInWithPassword({email:user.email,password,options:{captchaToken:await captchaToken("wdCaptcha")}});
    if(signError) throw new Error(/invalid login/i.test(signError.message)?"비밀번호가 맞지 않습니다.":koreanError(signError));
    wdNeedsLogin = true;
    if(needOtp) await verifyOtp(code);
    const blocked = await claimSession();
    if(blocked) throw new Error(blocked);
    if(!(await stillCurrentSession())) throw new Error("이 기기를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.");
    wdNeedsLogin = false;
    const {error}=await db.rpc("delete_my_account");
    if(error) throw new Error("탈퇴를 처리하지 못했습니다. (" + error.message + ")");
    clearTimeout(saveTimer);
    dirty = false;
    try { localStorage.removeItem(storageKey); } catch {}
    wdDialog.close();
    signedOutError = "";
    signedOutWarning = "";
    signedOutNotice = "탈퇴가 완료되었습니다. 그동안 이용해 주셔서 감사합니다.";
    await db.auth.signOut({scope:"local"});
    leaveApp();
  } catch(error){
    const text=String(error?.message||error);
    wdMessage(/^[가-힣]/.test(text)?text:koreanError(error));
  } finally {
    buttons.forEach(b=>{ b.disabled=false; });
  }
});
// ---------- 설정 메뉴 (이름 · 비밀번호 · 2단계 인증 · 상담·안내 수신) ----------
// 상담·안내 수신(선택 동의) 줄은 #adsSettings 버튼이 숨겨져 있는 동안(새 약관 적용 전) 함께 숨는다
const setDialog = document.querySelector("#settingsDialog");
const setState = (id,text,on=false)=>{ const el=document.querySelector(id); el.textContent=text; el.classList.toggle("on",on); };
document.querySelector("#openSettings").addEventListener("click",()=>{
  setState("#setOtpState","");
  setState("#setAdsState","");
  setDialog.showModal();
  hasOtp().then(on=>setState("#setOtpState",on?"사용 중":"사용 안 함",on)).catch(()=>{});
  if(!adminRole && !document.querySelector("#adsSettings").hidden)
    Promise.resolve(db.rpc("my_consent")).then(({data:mine,error})=>{ if(!error) setState("#setAdsState",mine?.ads===true?"받는 중":"받지 않음",mine?.ads===true); }).catch(()=>{});
});
// 항목을 누르면 설정 창을 닫고 해당 창을 연다 (창이 겹치지 않게 먼저 닫음)
setDialog.addEventListener("click",event=>{
  if(event.target === setDialog || event.target.closest("[data-set-close],.setrow button,#withdraw")) setDialog.close();
},true);
// ---------- 비밀번호 변경 ----------
const pwDialog = document.querySelector("#pwDialog");
const pwMessage = (text,ok=false)=>{ const box=document.querySelector("#pwMessage"); box.textContent=text; box.classList.toggle("ok",ok); };
const pwOtpRow = document.querySelector("#pwOtpRow");
document.querySelector("#changePassword").addEventListener("click",async()=>{
  document.querySelector("#pwForm").reset();
  pwMessage("");
  pwOtpRow.hidden = true;
  pwDialog.showModal();
  document.querySelector("#pwCurrent").focus();
  // OTP를 쓰는 계정은 비밀번호 확인 뒤 OTP도 다시 확인해야 이 기기를 현재 기기로 유지할 수 있음
  try { pwOtpRow.hidden = !(await hasOtp()); } catch {}
});
document.querySelector("#pwCancel").addEventListener("click",()=>pwDialog.close());
document.querySelector("#pwForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const current=document.querySelector("#pwCurrent").value;
  const next=document.querySelector("#pwNew").value;
  const again=document.querySelector("#pwConfirm").value;
  if(!current) return pwMessage("현재 비밀번호를 입력해 주세요.");
  if(next.length<8 || !(/[A-Za-z]/.test(next) && /\d/.test(next))) return pwMessage("새 비밀번호는 영문과 숫자를 섞어 8자 이상이어야 합니다.");
  if(next!==again) return pwMessage("새 비밀번호와 확인이 서로 다릅니다.");
  if(next===current) return pwMessage("현재 비밀번호와 다른 비밀번호를 입력해 주세요.");
  const otpCode=document.querySelector("#pwOtp").value.replace(/\D/g,"");
  const button=document.querySelector("#pwSubmit");
  button.disabled=true;
  pwMessage("확인하는 중…",true);
  try {
    // OTP를 쓰는 계정인지 다시 로그인하기 전에 확인 (다시 로그인하면 OTP 확인 전 단계로 돌아감)
    const needOtp = !pwOtpRow.hidden || await hasOtp();
    if(needOtp && !/^\d{6}$/.test(otpCode)){
      pwOtpRow.hidden = false;
      document.querySelector("#pwOtp").focus();
      throw new Error("구글 OTP 앱의 6자리 숫자를 입력해 주세요.");
    }
    // 현재 비밀번호 확인 (다시 로그인) 후 이 기기를 현재 기기로 다시 등록
    const {error:signError}=await db.auth.signInWithPassword({email:user.email,password:current,options:{captchaToken:await captchaToken("pwCaptcha")}});
    if(signError) throw new Error(/invalid login/i.test(signError.message)?"현재 비밀번호가 맞지 않습니다.":signError.message);
    // 다시 로그인하면 OTP 확인 전 단계가 되므로, OTP를 쓰는 계정은 여기서 OTP까지 확인
    if(needOtp) await verifyOtp(otpCode);
    await claimSession();
    const {error}=await db.auth.updateUser({password:next});
    if(error) throw error;
    pwMessage("비밀번호를 바꿨습니다. 다음 로그인부터 새 비밀번호를 사용하세요.",true);
    setTimeout(()=>pwDialog.close(),1800);
  } catch(error){
    const text=String(error?.message||error);
    pwMessage(/different|same/i.test(text)?"현재 비밀번호와 다른 비밀번호를 입력해 주세요."
      :/reauth|nonce/i.test(text)?"보안을 위해 다시 로그인한 뒤 바꿔 주세요."
      :/^[가-힣]/.test(text)?text:koreanError(error));
  } finally {
    button.disabled=false;
  }
});
if(!db){
  setAuthMode("login","서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.");
  authSubmit.disabled = true;
} else {
  db.auth.onAuthStateChange((event,session)=>{
    // Supabase advises not to wait on its own calls inside this callback.
    setTimeout(()=>{
      if(event === "PASSWORD_RECOVERY" || (recovering && session)){
        recovering = true;
        document.body.classList.add("signed-out");
        setAuthMode("newpass");
        return;
      }
      if(session?.user) enterApp(session.user);
      else if(event === "SIGNED_OUT" || user) leaveApp();
    },0);
  });
}
document.querySelector("#changeAdminName").addEventListener("click",changeAdminName);

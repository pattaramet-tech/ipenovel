// @vitest-environment jsdom
import React,{createElement} from "react";
import {cleanup,fireEvent,render,screen} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
const state=vi.hoisted(()=>({revision:0,date:"2026-12-16",mutate:vi.fn()}));
vi.mock("@/lib/trpc",()=>({trpc:{authorRegistration:{
  authorRate:{useQuery:()=>({data:{current:{shareBps:5000},pending:null,revision:state.revision,nextEffectiveDate:state.date,history:[],hasMore:false},isFetching:false,isError:false,refetch:vi.fn()})},
  scheduleRate:{useMutation:()=>({mutate:state.mutate,isPending:false})},
},useUtils:()=>({authorRegistration:{authorRate:{invalidate:vi.fn()}}})}}));
import AdminAuthorRatePanel from "./AdminAuthorRatePanel";
const panel=()=>createElement(AdminAuthorRatePanel,{accountId:11,userId:44,close:vi.fn()});
describe("admin rate schedule",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.revision=0;state.date="2026-12-16";state.mutate.mockClear();});
  afterEach(()=>{cleanup();vi.unstubAllGlobals();});
  it("requires exact confirmed rate and next period",()=>{
    render(panel());
    expect(screen.getByText("นักเขียน 50% / เว็บไซต์ 50%")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("ส่วนแบ่งนักเขียน (%)"),{target:{value:"62.50"}});
    fireEvent.click(screen.getByRole("button",{name:"กำหนดอัตรางวดถัดไป"}));
    expect(state.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"ยืนยันบันทึกอัตรา"}));
    expect(state.mutate).toHaveBeenCalledWith({expectedAccountId:11,userId:44,shareBps:6250,expectedRevision:0,expectedEffectiveDate:"2026-12-16",confirmed:true});
  });
  it("disables invalid rates and clears outdated confirmation",()=>{
    const view=render(panel());
    const input=screen.getByLabelText("ส่วนแบ่งนักเขียน (%)");
    fireEvent.change(input,{target:{value:"101"}});
    expect((screen.getByRole("button",{name:"กำหนดอัตรางวดถัดไป"}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input,{target:{value:"60"}});
    fireEvent.click(screen.getByRole("button",{name:"กำหนดอัตรางวดถัดไป"}));
    state.revision=1;state.date="2027-01-01";view.rerender(panel());
    expect(screen.queryByRole("button",{name:"ยืนยันบันทึกอัตรา"})).toBeNull();
    expect(state.mutate).not.toHaveBeenCalled();
  });
});

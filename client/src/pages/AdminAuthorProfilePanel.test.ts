// @vitest-environment jsdom
import React,{createElement} from "react";
import { cleanup,fireEvent,render,screen,waitFor,act } from "@testing-library/react";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({revision:1,fetching:false,mutate:vi.fn(),read:vi.fn(),refetch:vi.fn()}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorRegistration:{authorProfile:{useQuery:(input:unknown,options:unknown)=>{state.read(input,options);return {isSuccess:true,isFetching:state.fetching,isError:false,refetch:state.refetch,data:{userId:44,name:"Test account",penName:"Test pen",googleEmail:"linked@example.test",legalName:null,phone:null,applicationDetailsAvailable:false,bank:{configured:true,bankName:"Test Bank",accountHolder:"Test Holder",last4:"5678",revision:state.revision,updatedAt:new Date(0)}}};}}},
  useUtils:()=>({client:{authorRegistration:{revealAuthorBankAccount:{mutate:state.mutate}}}}),
}}));
vi.mock("sonner",()=>({toast:{error:vi.fn()}}));
import AdminAuthorProfilePanel from "./AdminAuthorProfilePanel";
const panel=()=>createElement(AdminAuthorProfilePanel,{accountId:11,userId:44,close:vi.fn()});
const begin=()=>fireEvent.click(screen.getByRole("button",{name:"แสดงเลขบัญชีเต็ม"}));
const confirm=()=>fireEvent.click(screen.getByRole("button",{name:"ยืนยันเปิดเลขบัญชี"}));
describe("admin author bank profile panel",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.revision=1;state.fetching=false;state.refetch.mockReset();state.mutate.mockReset();state.mutate.mockResolvedValue({userId:44,revision:1,accountNumber:"0012345678"});vi.spyOn(window,"confirm").mockImplementation(()=>{throw Error("native confirm must not be used");});});
  afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});
  it("shows masked current account; confirms inline without native dialog and hides on blur",async()=>{
    render(panel());
    expect(screen.getByText("•••• 5678")).toBeTruthy();
    expect(screen.queryByText("0012345678")).toBeNull();
    begin();
    expect(screen.getByRole("group",{name:"ยืนยันเปิดเลขบัญชี"})).toBeTruthy();
    expect(state.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"ยกเลิก"}));
    expect(state.mutate).not.toHaveBeenCalled();
    begin();confirm();
    await waitFor(()=>expect(screen.getByText("0012345678")).toBeTruthy());
    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.mutate).toHaveBeenCalledWith({expectedAccountId:11,userId:44,expectedRevision:1,confirmed:true,purpose:"payout_review"});
    expect(window.confirm).not.toHaveBeenCalled();
    fireEvent.blur(window);
    expect(screen.queryByText("0012345678")).toBeNull();
  });
  it("cancels a confirmation if window loses focus or bank revision changes",()=>{
    const view=render(panel());begin();fireEvent.blur(window);
    expect(screen.queryByRole("button",{name:"ยืนยันเปิดเลขบัญชี"})).toBeNull();
    begin();state.revision=2;view.rerender(panel());
    expect(screen.queryByRole("button",{name:"ยืนยันเปิดเลขบัญชี"})).toBeNull();
    expect(state.mutate).not.toHaveBeenCalled();
  });
  it("ignores a late response after blur or refetch",async()=>{
    let resolve:(value:unknown)=>void=()=>{};
    state.mutate.mockImplementation(()=>new Promise(r=>{resolve=r;}));
    const view=render(panel());
    begin();confirm();fireEvent.blur(window);
    await act(async()=>resolve({userId:44,revision:1,accountNumber:"0012345678"}));
    expect(screen.queryByText("0012345678")).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
    begin();confirm();
    state.fetching=true;view.rerender(panel());
    await act(async()=>resolve({userId:44,revision:1,accountNumber:"0012345678"}));
    state.fetching=false;view.rerender(panel());
    expect(screen.queryByText("0012345678")).toBeNull();
  });
  it("reports a stale revision, reloads and requires a new confirmation",async()=>{
    state.mutate.mockRejectedValueOnce({data:{code:"CONFLICT"},message:"raw server details must not render"});
    render(panel());begin();confirm();
    await waitFor(()=>expect(screen.getByRole("alert").textContent).toContain("บัญชีรับเงินมีการเปลี่ยนแปลง"));
    expect(state.refetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("raw server details must not render")).toBeNull();
    expect(screen.queryByText("0012345678")).toBeNull();
    expect(screen.queryByRole("button",{name:"ยืนยันเปิดเลขบัญชี"})).toBeNull();
  });
  it("hides on demand and automatically after 30 seconds",async()=>{
    vi.useFakeTimers();
    render(panel());begin();
    await act(async()=>{confirm();});
    expect(screen.getByText("0012345678")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"ซ่อนเลขบัญชี"}));
    expect(screen.queryByText("0012345678")).toBeNull();
    begin();await act(async()=>{confirm();});
    expect(screen.getByText("0012345678")).toBeTruthy();
    act(()=>vi.advanceTimersByTime(30000));
    expect(screen.queryByText("0012345678")).toBeNull();
  });
});

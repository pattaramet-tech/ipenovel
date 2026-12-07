// @vitest-environment jsdom
import React,{createElement} from "react";
import { cleanup,fireEvent,render,screen,waitFor,act } from "@testing-library/react";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({revision:1,mutate:vi.fn(),read:vi.fn(),refetch:vi.fn()}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorRegistration:{authorProfile:{useQuery:(input:unknown,options:unknown)=>{state.read(input,options);return {isSuccess:true,isFetching:false,isError:false,refetch:state.refetch,data:{userId:44,name:"Test account",penName:"Test pen",googleEmail:"linked@example.test",legalName:null,phone:null,applicationDetailsAvailable:false,bank:{configured:true,bankName:"Test Bank",accountHolder:"Test Holder",last4:"5678",revision:state.revision,updatedAt:new Date(0)}}};}}},
  useUtils:()=>({client:{authorRegistration:{revealAuthorBankAccount:{mutate:state.mutate}}}}),
}}));
vi.mock("sonner",()=>({toast:{error:vi.fn()}}));
import AdminAuthorProfilePanel from "./AdminAuthorProfilePanel";
const panel=()=>createElement(AdminAuthorProfilePanel,{accountId:11,userId:44,close:vi.fn()});
describe("admin author bank profile panel",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.revision=1;state.mutate.mockReset();state.mutate.mockResolvedValue({userId:44,revision:1,accountNumber:"0012345678"});vi.spyOn(window,"confirm").mockReturnValue(true);});
  afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();});
  it("shows masked current account; requires confirmation, uses direct mutation and hides on blur",async()=>{
    render(panel());
    expect(screen.getByText("•••• 5678")).toBeTruthy();
    expect(screen.queryByText("0012345678")).toBeNull();
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button",{name:"แสดงเลขบัญชีเต็ม"}));
    expect(state.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"แสดงเลขบัญชีเต็ม"}));
    await waitFor(()=>expect(screen.getByText("0012345678")).toBeTruthy());
    expect(state.mutate).toHaveBeenCalledWith({expectedAccountId:11,userId:44,expectedRevision:1,confirmed:true,purpose:"payout_review"});
    fireEvent.blur(window);
    expect(screen.queryByText("0012345678")).toBeNull();
  });
  it("ignores a late response after hiding or a revision change",async()=>{
    let resolve:(value:unknown)=>void=()=>{};
    state.mutate.mockImplementation(()=>new Promise(r=>{resolve=r;}));
    const view=render(panel());
    fireEvent.click(screen.getByRole("button",{name:"แสดงเลขบัญชีเต็ม"}));
    fireEvent.blur(window);
    await act(async()=>resolve({userId:44,revision:1,accountNumber:"0012345678"}));
    expect(screen.queryByText("0012345678")).toBeNull();
    state.mutate.mockResolvedValue({userId:44,revision:1,accountNumber:"0012345678"});
    fireEvent.click(screen.getByRole("button",{name:"แสดงเลขบัญชีเต็ม"}));
    await waitFor(()=>expect(screen.getByText("0012345678")).toBeTruthy());
    state.revision=2;view.rerender(panel());
    expect(screen.queryByText("0012345678")).toBeNull();
  });
});

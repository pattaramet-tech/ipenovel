// @vitest-environment jsdom
import React, { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state=vi.hoisted(()=>({
  accountId:11,
  revision:1,
  mutate:vi.fn(async (_input:unknown)=>({})),
  invalidate:vi.fn(async (_input:unknown)=>{}),
  read:vi.fn(),
}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:state.accountId,role:"author"},loading:false})}));
vi.mock("@/components/AdminLayout",()=>({default:({children}:{children:React.ReactNode})=>children}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorBankProfile:{get:{useQuery:(input:unknown)=>{
    state.read(input);
    return {data:{configured:true,revision:state.revision,bankName:"Test Bank",last4:"1234"},isSuccess:true,isFetching:false,isError:false,refetch:vi.fn()};
  }}},
  useUtils:()=>({client:{authorBankProfile:{save:{mutate:state.mutate}}},authorBankProfile:{get:{invalidate:state.invalidate}}}),
}}));
vi.mock("sonner",()=>({toast:{error:vi.fn(),success:vi.fn()}}));
import AdminAuthorBankProfilePage from "./AdminAuthorBankProfilePage";

function fill(){
  fireEvent.change(screen.getByLabelText("ชื่อธนาคาร"),{target:{value:"Test Bank"}});
  fireEvent.change(screen.getByLabelText("ชื่อเจ้าของบัญชี (ตามสมุดบัญชี)"),{target:{value:"Test Person"}});
  fireEvent.change(screen.getByLabelText("เลขบัญชี (8–16 หลัก)"),{target:{value:"0012345678"}});
  fireEvent.click(screen.getByRole("checkbox"));
}
const saveButton=()=>screen.getByRole("button",{name:"บันทึกบัญชีรับเงิน"}) as HTMLButtonElement;
describe("author bank profile draft safety",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.accountId=11;state.revision=1;state.mutate.mockReset().mockResolvedValue({});state.read.mockClear();});
  afterEach(()=>{cleanup();vi.unstubAllGlobals();});
  it("blocks a stale draft after a background revision refresh and requires re-entry",async()=>{
    const view=render(createElement(AdminAuthorBankProfilePage));
    fill();
    expect(saveButton().disabled).toBe(false);
    state.revision=2;
    view.rerender(createElement(AdminAuthorBankProfilePage));
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(saveButton());
    expect(state.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"เริ่มใหม่"}));
    expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe("");
    fill();
    fireEvent.click(saveButton());
    await waitFor(()=>expect(state.mutate).toHaveBeenCalledTimes(1));
    expect(state.mutate).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:11,expectedRevision:2,confirmed:true}));
    await waitFor(()=>expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe(""));
  });
  it("discards the prior account draft and scopes the query to the new account",()=>{
    const view=render(createElement(AdminAuthorBankProfilePage));
    fill();
    state.accountId=22;
    view.rerender(createElement(AdminAuthorBankProfilePage));
    expect(state.read).toHaveBeenLastCalledWith({expectedAccountId:22});
    expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe("");
    expect(saveButton().disabled).toBe(true);
    expect(state.mutate).not.toHaveBeenCalled();
  });
  it("clears confirmation and sensitive inputs after a rejected save",async()=>{
    state.mutate.mockRejectedValueOnce(new Error("conflict"));
    render(createElement(AdminAuthorBankProfilePage));
    fill();
    fireEvent.click(saveButton());
    await waitFor(()=>expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe(""));
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(saveButton().disabled).toBe(true);
  });
});

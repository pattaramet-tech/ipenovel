// @vitest-environment jsdom
import React,{createElement} from "react";
import { cleanup,fireEvent,render,screen,waitFor } from "@testing-library/react";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({
  id:11,
  status:"eligible",
  revision:0,
  mutate:vi.fn(async (_input:unknown)=>({status:"pending"})),
  refetch:vi.fn(async()=>{}),
}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:state.id,role:"user"},loading:false,refresh:vi.fn()})}));
vi.mock("@/hooks/useDocumentHead",()=>({useDocumentHead:vi.fn()}));
vi.mock("sonner",()=>({toast:{success:vi.fn(),error:vi.fn()}}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorRegistration:{status:{useQuery:()=>({data:{status:state.status,revision:state.revision,email:"linked@example.test"},isFetching:false,isError:false,refetch:state.refetch})}},
  useUtils:()=>({client:{authorRegistration:{submit:{mutate:state.mutate}}}}),
}}));
import AuthorRegisterPage from "./AuthorRegisterPage";
const fill=()=>{
  for(const [label,value] of [["ชื่อ–นามสกุลจริง","Test Applicant"],["นามปากกา","Test Writer"],["เบอร์โทรศัพท์ (9–10 หลัก)","0812345678"],["ชื่อธนาคาร","Test Bank"],["ชื่อเจ้าของบัญชี (ตามสมุดบัญชี)","Test Applicant"],["เลขบัญชี (8–16 หลัก)","0012345678"]])fireEvent.change(screen.getByLabelText(label),{target:{value}});
};
const button=()=>screen.getByRole("button",{name:"ส่งใบสมัคร"}) as HTMLButtonElement;
describe("full author application",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.id=11;state.status="eligible";state.revision=0;state.mutate.mockClear();});
  afterEach(()=>{cleanup();vi.unstubAllGlobals();});
  it("requires a complete application and consent; binds the current account and revision",async()=>{
    render(createElement(AuthorRegisterPage));
    expect(button().disabled).toBe(true);
    expect(screen.queryByLabelText("อีเมล Google ที่เชื่อมบัญชี")).toBeNull();
    expect(screen.queryByDisplayValue("linked@example.test")).toBeNull();
    expect(screen.getByText("ใช้บัญชี Google ที่เชื่อมไว้แล้ว ไม่ต้องกรอกอีเมลซ้ำ")).toBeTruthy();
    fill();expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await waitFor(()=>expect(state.mutate).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:11,revision:0,application:expect.objectContaining({consent:true,bank:expect.objectContaining({accountNumber:"0012345678"})})})));
    expect(state.mutate.mock.calls[0][0]).not.toHaveProperty("application.email");
    await waitFor(()=>expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe(""));
  });
  it("retains the legacy request path and clears a draft on account/revision change",()=>{
    state.status="needs_details";state.revision=7;
    const view=render(createElement(AuthorRegisterPage));
    expect(screen.getByText(/คำขอเดิมของคุณยังอยู่/)).toBeTruthy();
    fill();fireEvent.click(screen.getByRole("checkbox"));
    state.id=22;view.rerender(createElement(AuthorRegisterPage));
    expect((screen.getByLabelText("เลขบัญชี (8–16 หลัก)") as HTMLInputElement).value).toBe("");
    expect(button().disabled).toBe(true);
    fill();state.revision=8;view.rerender(createElement(AuthorRegisterPage));
    expect((screen.getByLabelText("นามปากกา") as HTMLInputElement).value).toBe("");
  });
});

// @vitest-environment jsdom
import React,{createElement} from "react";
import { cleanup,fireEvent,render,screen } from "@testing-library/react";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({role:"admin",complete:false,list:vi.fn(),detail:vi.fn(),manage:vi.fn(),authors:vi.fn()}));
vi.mock("@/_core/hooks/useAuth",()=>({useAuth:()=>({user:{id:11,role:state.role},loading:false})}));
vi.mock("@/components/AdminLayout",()=>({default:({children}:{children:React.ReactNode})=>children}));
vi.mock("sonner",()=>({toast:{success:vi.fn(),error:vi.fn()}}));
vi.mock("@/lib/trpc",()=>({trpc:{
  authorRegistration:{
    list:{useQuery:(input:unknown)=>{state.list(input);return {data:{rows:[{userId:33,revision:7,role:"user",status:"pending",name:"Test Applicant",complete:state.complete}],nextCursor:null},isError:false,isLoading:false,refetch:vi.fn()};}},
    authors:{useQuery:(input:unknown)=>{state.authors(input);return {data:{rows:[{userId:44,penName:"Existing writer",bankConfigured:true}],nextCursor:null},refetch:vi.fn()};}},
    pendingCount:{useQuery:()=>({data:{pending:1},refetch:vi.fn()})},
    details:{useQuery:(input:unknown,options:unknown)=>{state.detail(input,options);return {data:state.complete?{complete:true,legalName:"Test Applicant",penName:"Writer",phone:"0812345678",email:"linked@example.test",bankName:"Test Bank",accountHolder:"Test Applicant",last4:"5678"}:{complete:false},isSuccess:true,isError:false,isFetching:false};}},
    manage:{useMutation:()=>({mutate:state.manage,isPending:false})},
  },
  useUtils:()=>({authorRegistration:{list:{invalidate:vi.fn()},pendingCount:{invalidate:vi.fn()},authors:{invalidate:vi.fn()}}}),
}}));
import AdminAuthorRegistrationsPage from "./AdminAuthorRegistrationsPage";
describe("author management review",()=>{
  beforeEach(()=>{vi.stubGlobal("React",React);state.role="admin";state.complete=false;state.list.mockClear();state.manage.mockClear();state.detail.mockClear();vi.spyOn(window,"confirm").mockReturnValue(true);});
  afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();});
  it("defaults to pending, blocks approval of incomplete requests, then reviews the complete revision",()=>{
    const view=render(createElement(AdminAuthorRegistrationsPage));
    expect(state.list).toHaveBeenCalledWith(expect.objectContaining({status:"pending",expectedAccountId:11}));
    expect(screen.getByText("คำขอรออนุมัติ: 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"ตรวจรายละเอียด"}));
    expect((screen.getByRole("button",{name:"อนุมัติ"}) as HTMLButtonElement).disabled).toBe(true);
    state.complete=true;view.rerender(createElement(AdminAuthorRegistrationsPage));
    expect(screen.getByText("•••• 5678")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"อนุมัติ"}));
    expect(state.manage).toHaveBeenCalledWith(expect.objectContaining({expectedAccountId:11,userId:33,revision:7,action:"approve"}));
    fireEvent.click(screen.getByRole("button",{name:"รายชื่อนักเขียน"}));
    expect(screen.getByText(/Existing writer/)).toBeTruthy();
  });
  it("does not mount management queries for author accounts",()=>{
    state.role="author";render(createElement(AdminAuthorRegistrationsPage));
    expect(state.list).not.toHaveBeenCalled();expect(state.detail).not.toHaveBeenCalled();
  });
});

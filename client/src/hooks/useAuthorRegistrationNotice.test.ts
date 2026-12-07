// @vitest-environment jsdom
import { renderHook,cleanup } from "@testing-library/react";
import { describe,it,expect,vi,afterEach,beforeEach } from "vitest";
const state=vi.hoisted(()=>({pending:2,read:vi.fn(),notice:vi.fn(),success:true}));
vi.mock("@/lib/trpc",()=>({trpc:{authorRegistration:{pendingCount:{useQuery:(input:unknown,options:unknown)=>{state.read(input,options);return {data:{pending:state.pending},isSuccess:state.success};}}}}}));
vi.mock("sonner",()=>({toast:{info:state.notice}}));
import { useAuthorRegistrationNotice } from "./useAuthorRegistrationNotice";
describe("admin registration notice",()=>{
  beforeEach(()=>{state.pending=2;state.success=true;state.read.mockClear();state.notice.mockClear();});
  afterEach(cleanup);
  it("shows pending count and notifies on increase without leaking account changes",()=>{
    const view=renderHook(({id}:{id:number|null})=>useAuthorRegistrationNotice(id),{initialProps:{id:11 as number|null}});
    expect(view.result.current).toBe(2);
    expect(state.notice).not.toHaveBeenCalled();
    state.pending=3;view.rerender({id:11});
    expect(view.result.current).toBe(3);expect(state.notice).toHaveBeenCalledTimes(1);
    state.pending=8;view.rerender({id:22});
    expect(view.result.current).toBe(8);expect(state.notice).toHaveBeenCalledTimes(1);
    view.rerender({id:null});
    expect(view.result.current).toBeUndefined();
    expect(state.read).toHaveBeenLastCalledWith({expectedAccountId:1},expect.objectContaining({enabled:false}));
  });
});

// @vitest-environment jsdom
import React,{createElement} from "react";
import {render,cleanup,screen,fireEvent} from "@testing-library/react";
import {beforeEach,afterEach,it,describe,expect,vi} from "vitest";
const state=vi.hoisted(()=>({preview:{mutate:vi.fn(),reset:vi.fn(),data:null as any,isPending:false,isError:false},record:{mutate:vi.fn(),reset:vi.fn(),data:null as any,isPending:false,isError:false,isSuccess:false}}));
vi.mock("@/lib/trpc",()=>({trpc:{useUtils:()=>({authorPayout:{queue:{invalidate:vi.fn()},center:{invalidate:vi.fn()},preview:{invalidate:vi.fn()}},authorRegistration:{refundAudit:{invalidate:vi.fn()}}}),authorRegistration:{adjustmentPreview:{useMutation:()=>state.preview},adjustmentRecord:{useMutation:()=>state.record}}}}));
import AdminAuthorAdjustment from "./AdminAuthorAdjustment";
const btn=(name:string)=>screen.getByRole("button",{name}) as HTMLButtonElement;
describe("AUTHOR-13R2 adjustment UI",()=>{
 beforeEach(()=>{vi.stubGlobal("React",React);vi.spyOn(window,"confirm").mockReturnValue(true);state.preview.data=null;state.preview.mutate.mockClear();state.record.mutate.mockClear();});
 afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();});
 it("requires valid JSON, previews account bound, and only records with digest and confirmation",()=>{
  const view=render(createElement(AdminAuthorAdjustment,{accountId:9}));
  expect(btn("ตรวจร่างปรับยอด").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("เอกสารหลักฐานปรับยอด JSON"),{target:{value:"{"}});fireEvent.click(btn("ตรวจร่างปรับยอด"));expect(screen.getByRole("alert")).toBeTruthy();
  const manifest={kind:"compensate"};fireEvent.change(screen.getByLabelText("เอกสารหลักฐานปรับยอด JSON"),{target:{value:JSON.stringify(manifest)}});fireEvent.click(btn("ตรวจร่างปรับยอด"));
  expect(state.preview.mutate).toHaveBeenCalledWith({expectedAccountId:9,manifest});
  state.preview.data={plan:{kind:"compensate",periodStart:"2026-12-01",digest:"a".repeat(64),lines:[]}};view.rerender(createElement(AdminAuthorAdjustment,{accountId:9}));
  expect(btn("บันทึกผลปรับยอด").disabled).toBe(true);fireEvent.click(screen.getByRole("checkbox"));fireEvent.click(btn("บันทึกผลปรับยอด"));expect(state.record.mutate).toHaveBeenCalledWith({expectedAccountId:9,manifest,expectedDigest:"a".repeat(64),confirmed:true},expect.anything());
  fireEvent.change(screen.getByLabelText("เอกสารหลักฐานปรับยอด JSON"),{target:{value:"{}"}});expect(screen.queryByRole("button",{name:"บันทึกผลปรับยอด"})).toBeNull();
 });
});

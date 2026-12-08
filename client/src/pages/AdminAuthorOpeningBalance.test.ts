// @vitest-environment jsdom
import React,{createElement} from "react";
import {render,cleanup,screen,fireEvent} from "@testing-library/react";
import {beforeEach,afterEach,it,describe,expect,vi} from "vitest";
const state=vi.hoisted(()=>({mutate:vi.fn(),reset:vi.fn(),data:null as any,isPending:false,isError:false}));
vi.mock("@/lib/trpc",()=>({trpc:{authorPayout:{openingBalancePreview:{useMutation:()=>state}}}}));
import AdminAuthorOpeningBalance from "./AdminAuthorOpeningBalance";
const button=(label:string)=>screen.getByRole("button",{name:label}) as HTMLButtonElement;
const fill=()=>{fireEvent.change(screen.getByLabelText("รหัสนักเขียน"),{target:{value:"21"}});fireEvent.change(screen.getByLabelText("เอกสารกระทบยอด JSON"),{target:{value:'{"sales":[]}'}});};
describe("AUTHOR-12 draft UI",()=>{
 beforeEach(()=>{vi.stubGlobal("React",React);state.data=null;state.isPending=false;state.isError=false;state.mutate.mockClear();state.reset.mockClear();});
 afterEach(()=>{cleanup();vi.unstubAllGlobals();});
 it("requires input, binds actor and target, and has no payment control",()=>{
   render(createElement(AdminAuthorOpeningBalance,{accountId:9}));expect(button("ตรวจร่างยอดยกมา").disabled).toBe(true);fill();fireEvent.click(button("ตรวจร่างยอดยกมา"));expect(state.mutate).toHaveBeenCalledWith({expectedAccountId:9,userId:21,manifest:{sales:[]}});expect(screen.queryByRole("button",{name:"อนุมัติรายการ"})).toBeNull();
 });
 it("rejects invalid JSON and target",()=>{
   render(createElement(AdminAuthorOpeningBalance,{accountId:9}));fill();fireEvent.change(screen.getByLabelText("เอกสารกระทบยอด JSON"),{target:{value:"{"}});fireEvent.click(button("ตรวจร่างยอดยกมา"));expect(screen.getByRole("alert")).toBeTruthy();expect(state.mutate).not.toHaveBeenCalled();
 });
 it("does not display another account report, suppresses blocked amount",()=>{
   const view=render(createElement(AdminAuthorOpeningBalance,{accountId:9}));fill();
   state.data={actorAdminId:9,authorUserId:21,status:"BLOCKED",sourceChecks:[],paidChecks:[],candidateOpeningBalanceSatang:null,blockers:["DUPLICATE_SOURCE"],digest:"a".repeat(64)};
   view.rerender(createElement(AdminAuthorOpeningBalance,{accountId:9}));expect(screen.getByText("DUPLICATE_SOURCE")).toBeTruthy();expect(screen.queryByText(/ยอดยกมาฉบับร่าง/)).toBeNull();
   view.rerender(createElement(AdminAuthorOpeningBalance,{accountId:10}));expect(screen.queryByText("DUPLICATE_SOURCE")).toBeNull();
 });
});

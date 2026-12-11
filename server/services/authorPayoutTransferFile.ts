import * as XLSX from "xlsx";
import type {PayoutExportFormat} from "../../shared/authorPayoutApproval";
export type TransferRow={reviewId:number;bankName:string;accountHolder:string;accountNumber:string;amountSatang:string};
function baht(satang:string){const v=BigInt(satang).toString().padStart(3,"0");return v.slice(0,-2)+"."+v.slice(-2);}
function csvCell(value:string){
 // Quote all fields; spreadsheet formula prefixes in names are escaped.
 const safe=/^[\s]*[=+\-@\t\r\n]/.test(value)?"'"+value:value;
 return '"'+safe.replace(/"/g,'""')+'"';
}
export function transferFile(format:PayoutExportFormat,exportId:string,businessDate:string,rows:readonly TransferRow[]){
 const table=[["export_id","payout_date_bangkok","review_id","bank_name","account_holder","account_number","amount_thb"],...rows.map(r=>[exportId,businessDate,String(r.reviewId),r.bankName,r.accountHolder,r.accountNumber,baht(r.amountSatang)])];
 // XLSX cells are literal strings, including account numbers and exact decimal amounts.
 // CSV preserves digit strings on disk; import account_number as TEXT (not an Excel double-click).
 const bytes=format==="csv"?Buffer.from("\uFEFF"+table.map(r=>r.map(csvCell).join(",")).join("\r\n")+"\r\n","utf8"):Buffer.from((()=>{const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(table),"Transfers");return XLSX.write(book,{type:"buffer",bookType:"xlsx"});})());
 return {fileName:"ipenovel-payout-"+businessDate+"-"+exportId+"."+format,mimeType:format==="csv"?"text/csv;charset=utf-8":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",base64:bytes.toString("base64")};
}

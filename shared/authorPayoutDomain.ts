// All financial arithmetic remains in integer satang.
export function bahtInputToSatang(value:string):string|null{
  if(!/^(?:0|[1-9][0-9]{0,19})(?:\.[0-9]{1,2})?$/.test(value))return null;
  const [baht,fraction=""]=value.split(".");
  return (BigInt(baht)*BigInt(100)+BigInt(fraction.padEnd(2,"0"))).toString();
}
export function payoutBalance(receipts:{amount:string}[]){
  const amount=receipts.reduce((a,r)=>a+BigInt(r.amount),BigInt(0));
  return {amountSatang:amount.toString(),positive:amount>BigInt(0),fits:amount<BigInt("10000000000000000000000")};
}
export function normalizePayoutEvidence(input:{externalReference:string;paidAt:string;amountSatang:string;attestExternalTransfer:boolean},expected:string){
  const reference=input.externalReference.trim().toUpperCase(),paidAt=new Date(input.paidAt);
  if(!input.attestExternalTransfer||!/^[-A-Z0-9_.:/]{6,100}$/.test(reference)||!Number.isFinite(paidAt.getTime())||paidAt.getMilliseconds()!==0||input.amountSatang!==expected||!(/^[1-9][0-9]{0,21}$/).test(expected))return null;
  return {reference,paidAt};
}

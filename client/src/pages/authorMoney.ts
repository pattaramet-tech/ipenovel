export function formatAuthorMoney(satang:string){
  const n=BigInt(satang),negative=n<BigInt(0),v=(negative?-n:n).toString().padStart(3,"0");
  return (negative?"−":"")+"฿"+v.slice(0,-2).replace(/\B(?=(\d{3})+(?!\d))/g,",")+"."+v.slice(-2);
}

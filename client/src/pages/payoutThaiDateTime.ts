/** Turn a Thai-local 24-hour datetime input into an explicit +07:00 timestamp for the unchanged API. */
export function toBangkokIso(value:string):string|null {
 const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
 if(!m)return null;
 const [year,month,day,hour,minute]=m.slice(1).map(Number);
 if(year<1000||month<1||month>12||day<1||day>31||hour>23||minute>59)return null;
 const bangkokMs=Date.UTC(year,month-1,day,hour,minute);
 const check=new Date(bangkokMs);
 if(Number.isNaN(bangkokMs)||check.getUTCFullYear()!==year||check.getUTCMonth()!==month-1||check.getUTCDate()!==day)return null;
 return value+":00+07:00";
}

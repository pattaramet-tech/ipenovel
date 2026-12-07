/** Retry only a confirmed InnoDB deadlock victim on a NEW transaction.
 * Never retry an ambiguous commit/network error or a lock-wait timeout.
 * The callback must own the whole transaction; no external side effects.
 */
export async function retryEarningsDeadlock<T>(attempt:()=>Promise<T>):Promise<T>{
  for(let i=0;;i++){
    try{return await attempt();}
    catch(error){
      let cause:unknown=error,deadlock=false;
      for(let depth=0;depth<8&&cause&&typeof cause==="object";depth++){
        const e=cause as {errno?:number;code?:string;cause?:unknown};
        if(e.errno===1213||e.code==="ER_LOCK_DEADLOCK"){deadlock=true;break;}
        cause=e.cause;
      }
      if(!deadlock||i>=2)throw error;
      await new Promise<void>(resolve=>setTimeout(resolve,20*(i+1)+Math.floor(Math.random()*30)));
    }
  }
}

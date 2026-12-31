import { canonicalizePath } from "../../common/paths.js";
import type {Session, SessionsWatchEvent} from "@anywhere-labs/aap";
import type {CallerIdentity} from "../../common/caller.js";
import type {StateDb} from "../../storage/state-db.js";
import {DatabaseSync} from "node:sqlite";
import {lstatSync} from "node:fs";
import path from "node:path";
import os from "node:os";

export function ownerView(c?:CallerIdentity):boolean {
  if (!c || c.shareId || c.role==="collaborator") return false;
  if (c.clientPlatform==="desktop") return c.surface==="local" && c.kind==="local_client";
  if(c.clientPlatform!=="ios" || c.role!=="owner" || !c.e2ePeerKey) return false;
  return (c.kind==="remote_e2e_client" && c.surface==="remote" && !!c.tunnelSealed && !!c.tunnelId &&
    c.clientId==="e2e:"+c.e2ePeerKey) || (c.kind==="lan_e2e_client" && c.surface==="lan");
}

function drivePath(value:unknown) {
  if(typeof value!=="string")return;
  const plain=value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/,"");
  if(!/^[A-Za-z]:\\/.test(plain) || plain.slice(2).includes(":"))return;
  const dir=path.normalize(plain);
  if(dir!==path.parse(dir).root)return dir;
}

// Return copies for owner sidebar RPCs only. Never write a cwd back to the hub,
// change a command target or infer that siblings belong to the same project.
export function sidebarSessions(rows:Session[], state:StateDb, env:NodeJS.ProcessEnv):Session[] {
  if(process.platform!=="win32" || !rows.some(s=>s.agent.id==="codex"))return rows;
  const home=drivePath(env.CODEX_HOME?.trim()||path.join(os.homedir(),".codex"));
  if(!home)return rows;
  let db:DatabaseSync|undefined;
  try{
    const file=path.join(home,"state_5.sqlite");
    if(!lstatSync(file).isFile())return rows;
    db=new DatabaseSync(file,{readOnly:true});
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=35");
    const lookup=db.prepare("SELECT t.cwd, r.path FROM threads t JOIN projects p ON p.id=t.project_id "+
      "JOIN project_roots r ON r.project_id=p.id WHERE t.id=? AND t.archived=0 LIMIT 2");
    const known=new Map<string,boolean>();
    return rows.map(s=>{
      const id=s.native_session_id, old=drivePath(s.cwd);
      if(s.agent.id!=="codex" || !id || s.id!=="codex:"+id || !old)return s;
      if(!known.has(old))known.set(old,lstatSync(old,{throwIfNoEntry:false})!==undefined);
      if(known.get(old))return s;
      const matches=lookup.all(id);
      if(matches.length!==1 || drivePath(matches[0]!.cwd)?.toLowerCase()!==old.toLowerCase())return s;
      const root=drivePath(matches[0]!.path);
      if(!root || root.toLowerCase()===old.toLowerCase())return s;
      const from=state.getProjectByCwd(old), to=state.getProjectByCwd(root);
      if(!from || from.manual || from.archived || !to || to.manual || to.archived)return s;
      if(!lstatSync(root,{throwIfNoEntry:false})?.isDirectory())return s;
      return {...s,cwd:to.cwd};
    });
  }catch{return rows;}
  finally{db?.close();}
}

export function projectSidebar(rows: Session[], cwd: string | undefined, state: StateDb, env: NodeJS.ProcessEnv) {
  const projected = sidebarSessions(rows, state, env);
  const selected = cwd && canonicalizePath(cwd);
  return selected ? projected.filter(s => s.cwd && canonicalizePath(s.cwd) === selected) : projected;
}

export async function* watchSidebar(
  source: AsyncIterable<SessionsWatchEvent>, cwd: string | undefined, state: StateDb, env: NodeJS.ProcessEnv,
): AsyncIterable<SessionsWatchEvent> {
  const visible = new Map<string, Session>();
  for await (const event of source) {
    if (event.type === "sessions_snapshot") {
      const sessions = projectSidebar(event.sessions, cwd, state, env);
      visible.clear();
      if (cwd) for (const s of sessions) visible.set(s.id, s);
      yield { ...event, sessions };
    } else if (event.type === "session_upsert") {
      const [session] = projectSidebar([event.session], cwd, state, env);
      if (session) {
        if (cwd) visible.set(session.id, session);
        yield { ...event, session };
      } else if (visible.delete(event.session.id)) {
        yield { type: "sessions_snapshot", sessions: [...visible.values()] };
      }
    } else {
      if (event.type === "session_deleted" && cwd && !visible.delete(event.session_id)) continue;
      yield event;
    }
  }
}

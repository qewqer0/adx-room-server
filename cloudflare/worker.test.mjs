import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { build } from "esbuild";
import { zipSync } from "fflate";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { fileURLToPath } from "node:url";
import { librarySession } from "./link-agent.mjs";
import { linkRoute, validRequest, zipLimit } from "./paths.mjs";
import { registrationAddress } from "../accounts.mjs";

const root = fileURLToPath(new URL("./index.ts", import.meta.url));
const script = (await build({ entryPoints: [root], platform: "neutral", bundle: true, write: false,
  format: "esm", target: "es2023" })).outputFiles[0].text;
const address = "https://library.example.org";
const origin = "https://room.example.org";
const sha = value => createHash("sha256").update(value).digest("hex");
const key = randomBytes(32).toString("hex");
function fixture(fill = 7) {
  const files = {
    "maidata.txt": Buffer.from("&title=Worker Test\n&artist=Fixture\n&lv_1=3\n&inote_1=(120){4}1,2,3,4,E\n"),
    "track.wav": Buffer.alloc(120000, fill)
  };
  const data = zipSync(files);
  const hash = sha(Object.keys(files).sort().map(n => [n, files[n].length, sha(files[n])].join("\t") + "\n").join(""));
  return { data, hash };
}
async function runtime(t, bindings, outboundService) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, modules: true, script, compatibilityDate: "2026-12-07",
    durableObjects: { ROOMS: { className: "GameRoom", useSQLite: true },
      DIRECTORY: { className: "RoomDirectory", useSQLite: true },
      LIBRARY_LINK: { className: "LibraryLink", useSQLite: true } },
    r2Buckets: { CHARTS: "test-charts", LIBRARY_ZIPS: "test-archives" }, bindings, outboundService
  }));
  t.after(() => mf.dispose());
  await mf.ready;
  return (path, init) => mf.dispatchFetch(origin + path, init);
}
const post = (body, player) => ({ method: "POST", headers: player ? { "X-Player": player } : {}, body: JSON.stringify(body) });
test("private archives only accept scoped, integrity-checked tickets, independent of room objects", async t => {
  const send = await runtime(t, { LIBRARY_ORIGIN: address, LIBRARY_DELIVERY_KEY: key }, () => assert.fail("No origin fetch"));
  const path = "/api/library/archive";
  const { data } = fixture();
  function grant(op, expiry = Date.now() + 120000, hash = sha(data)) {
    const body = ["v1", expiry, data.length, hash, randomUUID()].join(".");
    return body + "." + createHmac("sha256", key).update("adx-archive-" + op + "-v1\n" + body).digest("hex");
  }
  const read = (body, headers = {}) => send(path, { method: "POST", headers, body });
  const write = (ticket, body = data) => send(path, { method: "PUT", body, headers: { "X-Archive-Grant": ticket } });
  const ticket = grant("get");
  assert.equal((await send(path)).status, 404);
  assert.equal((await read(ticket)).status, 404);
  assert.equal((await read(grant("put"))).status, 403);
  assert.equal((await write(ticket)).status, 403);
  assert.equal((await read(grant("get", Date.now() - 1))).status, 403);
  assert.equal((await read(grant("get", Date.now() + 300000))).status, 403);
  assert.equal((await read(ticket.replace(sha(data), sha("different")))).status, 403);
  assert.equal((await read(ticket, { Cookie: "test" })).status, 403);
  assert.equal((await read(ticket, { Origin: "null" })).status, 403);
  assert.equal((await write(grant("put"), data.subarray(1))).status, 400);
  assert.equal((await write(grant("put"), Buffer.alloc(data.length))).ok, false);
  assert.equal((await read(ticket)).status, 404);
  assert.equal((await write(grant("put"))).status, 204);
  assert.equal((await write(grant("put"))).status, 204);
  const response = await read(ticket, { Origin: address });
  assert.equal(response.headers.get("access-control-allow-origin"), address);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal(sha(Buffer.from(await response.arrayBuffer())), sha(data));
});

test("opt-in public library uses R2 even for legacy downloads, and never passes the visitor's credentials", async t => {
  const { data } = fixture(), digest = sha(data);
  const chart = "/api/library/charts/" + digest, logged = [], reports = [];
  let disabled = false;
  const send = await runtime(t, { PUBLIC_R2_LIBRARY: "1", LIBRARY_ORIGIN: address, LIBRARY_DELIVERY_KEY: key }, async req => {
    const u = new URL(req.url), path = u.pathname + u.search;
    const proof = req.headers.get("x-adx-r2-read");
    logged.push(path);
    if (path === "/api/accounts/me") return Response.json({ account: null, registrationOpen: true });
    if (path === "/api/library/charts" && req.method === "POST") {
      assert.equal(proof, null);
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    assert.ok(!req.headers.has("authorization") && !req.headers.has("cookie"));
    const [v,stamp,bucket,mac] = proof.split(";");
    assert.equal(v, "v1");
    assert.match(bucket,/^[a-f0-9]{24}$/);
    assert.equal(mac, createHmac("sha256", key).update(["adx-r2-read-v1",stamp,bucket,req.method,path].join("\n")).digest("hex"));
    assert.ok(!path.includes("/download?"));
    if (path.startsWith(chart + "/transfer?")) {
      if (disabled) return Response.json({ error: "Disabled" }, { status: 503 });
      const receipt = randomUUID(), value = ["v1",Date.now()+120000,data.length,digest,receipt].join(".");
      const grant = value + "." + createHmac("sha256",key).update("adx-archive-get-v1\n" + value).digest("hex");
      const sha256 = digest;
      return Response.json({ mode:"ordered", version:2, receipt, sha256, bytes:data.length,
        routes: [{ mode:"cloudflare", grant, url:address }] });
    }
    if (path.includes("/download-receipt/")) reports.push(path);
    return Response.json({ ok:true });
  });
  const headers = new Headers();
  headers.set("Authorization","Bearer " + key);
  headers.set("Cookie","adx_session=" + key);
  headers.set("X-ADX-R2-Read","injected");
  assert.equal((await (await send("/api/health")).json()).guestLibrary, true);
  assert.equal((await (await send("/api/accounts/me")).json()).guestLibrary, true);
  assert.equal((await send("/api/library/charts?q=guest", { headers })).status, 200);
  assert.equal((await send("/api/library/charts", { ...post({}), headers })).status, 401);
  assert.equal((await send("/api/admin/library/charts")).status, 404);
  assert.equal((await send(chart + "/download?source=pc")).status, 404);
  assert.equal((await send(chart + "/download?source=server")).status, 404);
  const plan = await (await send(chart + "/transfer?source=server&route=auto&plan=2", {headers})).json();
  assert.equal(plan.routes.length,1);
  assert.equal(plan.routes[0].url,origin + "/api/library/archive");
  const put = ["v1",Date.now()+120000,data.length,digest,randomUUID()].join(".");
  const grant = put + "." + createHmac("sha256",key).update("adx-archive-put-v1\n" + put).digest("hex");
  assert.equal((await send("/api/library/archive", {method:"PUT",body:data,headers:{"X-Archive-Grant":grant}})).status,204);
  const zip = await send(chart + "/download?source=server", { headers });
  assert.equal(zip.status,200);
  assert.equal(sha(Buffer.from(await zip.arrayBuffer())),digest);
  assert.equal(sha(Buffer.from(await (await send("/api/library/archive",{method:"POST",body:plan.routes[0].grant})).arrayBuffer())),digest);
  disabled = true;
  assert.equal((await send(chart + "/download?source=server")).status,503);
  for (let n=0; n<30 && reports.length<2; n++) await new Promise(resolve => setTimeout(resolve,20));
  assert.ok(reports.some(path => path.includes("result=ok")) && reports.some(path => path.includes("result=missing")));
  assert.ok(!logged.some(path => path.includes("/download?") || path.includes("route=oss")));
});

test("a signed statistics lookup can return an unexpired room cover only for the exact two hashes", async t => {
  const files = { "maidata.txt":Buffer.from("&title=Art Test\n&lv_2=4\n&inote_2=1,E\n"),
    "track.ogg":Buffer.from("demo"), "bg.png":Buffer.from([137,80,78,71,13,10,26,10]) };
  const bytes = zipSync(files);
  const chartHash = sha(Object.keys(files).sort().map(n => [n,files[n].length,sha(files[n])].join("\t")+"\n").join(""));
  const readKey = randomBytes(32).toString("hex");
  const send = await runtime(t,{ LIBRARY_ORIGIN:address, ROOM_READ_KEY:readKey, ROOM_STATS_KEY:key },async req => {
    assert.equal(req.headers.get("X-ADX-Room-Read"), readKey);
    return new Response(bytes,{ headers: { "Content-Length":String(bytes.length) } });
  });
  const path = "/api/bridge/room-cover";
  const room = await (await send("/api/create",post({name:"owner"}))).json();
  const check = await send("/api/room/"+room.room.code+"/check",post({chartHash,difficulty:2},room.token));
  assert.equal(check.status,200);
  const identity = sha(files["maidata.txt"])+":"+sha(files["track.ogg"]);
  const signed = (id,at=Date.now()) => {
    const body = JSON.stringify({ at, identity:id });
    const proof = createHmac("sha256",key).update("adx-room-cover-v1\n"+body).digest("hex");
    return send(path,{ method:"POST", body, headers:{ "X-ADX-Room-Cover":proof } });
  };
  assert.equal((await send(path,post({identity}))).status,404);
  assert.equal((await signed(identity,Date.now()-100000)).status,404);
  assert.equal((await signed(sha(files["maidata.txt"])+":"+sha("wrong"))).status,404);
  const image = await signed(identity);
  assert.equal(image.status,200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),files["bg.png"]);
});

test("standalone free room does not need a library, ECS or a new account", async t => {
  const send = await runtime(t, {}, () => new Response(null, { status: 501 }));
  assert.equal((await (await send("/api/health")).json()).library, false);
  assert.equal((await send("/api/library/charts")).status, 404);
  const info = await (await send("/api/create", post({ name: "owner", roomControls: true,
     randomSelection: true, roomType: "random" }))).json();
  assert.equal(info.room.roomType, "random");
  assert.equal((await send("/api/room/" + info.room.code + "/check", post({ chartHash: sha("x"), difficulty: 1 }))).status, 401);
});
test("allowlisted account and library traffic, no admin, no credentials on redirects", async t => {
  const seen = [];
  const send = await runtime(t, { LIBRARY_ORIGIN: address }, async req => {
    seen.push({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers), size: (await req.arrayBuffer()).byteLength });
    if (req.url.includes("redirect")) return new Response(null, { status: 302, headers: { location: "https://other.example.org" } });
    return new Response("OK", { headers: { "Set-Cookie": "not-needed", "X-Chart-Storage": "pc" } });
  });
  for (const path of ["/api/admin/accounts", "/library/admin", "/api/bridge/room-package/" + key, "/api/library/unknown",
        "/api/library/charts%2f..%2fadmin", "/api/accounts/me//other"]) {
    assert.equal((await send(path)).status, 404);
  }
  assert.equal(seen.length, 0);
  const requestKey = randomBytes(32).toString("hex");
  const r = await send("/api/library/charts?source=pc&limit=2", {
    headers: { authorization: "Bearer " + requestKey, cookie: "other=bad; adx_session=" + requestKey,
      "X-Player": requestKey, "X-Storage-Secret": "bad", "X-ADX-Room-Read": "bad" }
  });
  assert.equal(r.headers.get("x-chart-storage"), "pc");
  assert.equal(r.headers.get("Set-Cookie"), null);
  assert.match(r.headers.get("Cache-Control"), /no-store/);
  assert.equal(seen[0].url, address + "/api/library/charts?source=pc&limit=2");
  assert.equal(seen[0].headers.authorization, "Bearer " + requestKey);
  assert.equal(seen[0].headers.cookie, "adx_session=" + requestKey);
  for (const n of ["x-player","x-storage-secret","x-adx-room-read"]) assert.equal(seen[0].headers[n], undefined);
  assert.equal((await send("/api/accounts/login", post({ test: "json" }))).status, 200);
  assert.equal(seen[1].size, 15);
  assert.equal((await send("/api/library/charts", { method: "POST", body: new Uint8Array(9200) })).status, 200);
  assert.equal(seen[2].size, 9200);
  assert.equal((await send("/api/library/charts?redirect=true")).status, 502);
  assert.equal(seen.length, 4);
  assert.equal((await send("/api/accounts/change-password")).status, 404);
  const update = post({ currentPassword: randomBytes(16).toString("hex"), newPassword: randomBytes(16).toString("hex") });
  const result = await send("/api/accounts/change-password", {
    ...update, headers: { ...update.headers, authorization: seen[0].headers.authorization }
  });
  assert.equal(result.status, 200);
  assert.equal(seen[4].url, address + "/api/accounts/change-password");
  assert.equal(seen[4].headers.authorization, "Bearer " + requestKey);
});
test("only an authorised room publisher can trigger a PC lookup, then R2 hits avoid the PC", async t => {
  const sample = fixture();
  let attempts = 0;
  const send = await runtime(t, { LIBRARY_ORIGIN: address, ROOM_READ_KEY: key }, async req => {
    attempts++;
    if (req.headers.get("X-ADX-Room-Read") !== key || req.headers.has("x-player") || req.headers.has("authorization")) {
      return new Response(null, { status: 401 });
    }
    if (!req.url.endsWith("/api/bridge/room-package/" + sample.hash)) return new Response(null, { status: 404 });
    return new Response(sample.data, { headers: { "Content-Length": String(sample.data.length) } });
  });
  const base = await (await send("/api/create", post({ name: "owner" }))).json();
  const guest = await (await send("/api/join", post({ code: base.room.code, name: "guest" }))).json();
  const path = "/api/room/" + base.room.code;
  const check = { chartHash: sample.hash, difficulty: 1 };
  assert.equal((await send(path+"/check", post(check))).status, 401);
  assert.ok((await send(path+"/check", post(check, guest.token))).status >= 400);
  assert.equal(attempts, 0);
  const miss = await send(path+"/check", post({ ...check, chartHash: sha("missing") }, base.token));
  assert.deepEqual(await miss.json(), { exists: false });
  const reused = await send(path+"/check", post(check, base.token));
  assert.equal(reused.headers.get("X-ADX-Reuse"), "library");
  assert.equal((await reused.json()).song.chartHash, sample.hash);
  const stored = await send(path+"/package", { headers: { "X-Player": guest.token, "X-Chart-Package": sha(sample.data) } });
  assert.equal(sha(Buffer.from(await stored.arrayBuffer())), sha(sample.data));
  assert.equal((await (await send(path+"/check", post(check, base.token))).json()).song.chartHash, sample.hash);
  assert.equal(attempts, 2);
});
test("connector accepts only explicit library operations, never rooms, files, admin or absolute targets", async () => {
  for (const path of ["https://other.example.org/library","//other.example.org/library","/api/admin/accounts",
    "/api/rooms","/api/create","/ws/1234","/api/room/1234/package","/library/admin",
    "/api/accounts/../admin","/api/bridge/room-package/bad","/api/accounts/logout\r\nheader",linkRoute]) {
    for (const method of ["GET","POST","PUT","DELETE"]) assert.equal(validRequest(method,path),false);
  }
  const out = [];
  const receiver = librarySession(v => { if (typeof v === "string") out.push(JSON.parse(v)); },
    address, key, new AbortController().signal, () => assert.fail("Forbidden request reached origin."));
  const meta = "/api/library/charts/" + "c".repeat(64) + "/identity?source=pc";
  assert.equal(validRequest("GET",meta),true);
  assert.equal(validRequest("POST",meta),false);
  assert.equal(validRequest("GET",meta.replace("/identity","/credentials")),false);
  const cmd = { id: 1, method: "POST", path: "/api/library/charts", length: zipLimit+1 };
  await receiver(JSON.stringify(cmd));
  await receiver(JSON.stringify({ ...cmd, path: "/api/admin/accounts", length: 0 }));
  assert.deepEqual(out.map(v=>v.status),[404,404]);
});
test("authenticated outbound library connection, account cookies, bounded ZIP, and private room reuse", {timeout:35000}, async t => {
  const linkSecret = randomBytes(32).toString("hex");
  const registrationKey = randomBytes(32).toString("hex");
  const statsKey = randomBytes(32).toString("hex");
  const login = randomBytes(32).toString("hex");
  const source = fixture();
  const selected = fixture(8);
  const large = randomBytes(1200200);
  const calls = [];
  const send = await runtime(t, { LIBRARY_ORIGIN: address, ROOM_READ_KEY: key, LIBRARY_LINK_KEY: linkSecret,
    REGISTRATION_FORWARD_KEY: registrationKey, ROOM_STATS_KEY: statsKey },
    () => assert.fail("The connector must not issue fetch to an arbitrary target."));
  const connect = async secret => send(linkRoute,{headers: { Upgrade: "websocket", "X-ADX-Library-Link": secret }});
  assert.equal((await send(linkRoute)).status,404);
  assert.equal((await connect(key)).status,404);
  assert.equal((await send("/api/library/charts")).status,503);
  const attached = await connect(linkSecret);
  assert.equal(attached.status,101);
  const socket = attached.webSocket;
  socket.accept();
  const ctrl = new AbortController();
  t.after(()=>{ctrl.abort();try{socket.close(1000,"done");}catch{}});
  const receive = librarySession(x=>socket.send(x),address,key,ctrl.signal,async (url, init)=>{
    calls.push({url:url.href,headers:Object.fromEntries(init.headers),body:init.body});
    const suffix=url.pathname;
    if(suffix.startsWith("/api/bridge/"))return new globalThis.Response(suffix.endsWith(selected.hash) ? selected.data : source.data);
    if(suffix==="/api/accounts/login")return globalThis.Response.json({ok:true},{headers:{"Set-Cookie":"adx_session="+login+"; Secure; HttpOnly"}});
    if(suffix==="/api/library/charts" && init.method==="POST")return new globalThis.Response(large,{headers:{"x-chart-storage":"pc"}});
    if(suffix==="/api/library/charts/revision")return new globalThis.Response("",{status:307,headers:{location:"https://other.example.org"}});
    return globalThis.Response.json({ok:true});
  });
  socket.addEventListener("message",e=>{Promise.resolve(receive(e.data)).catch(error=>assert.fail(error.message));});
  const auth=await send("/api/accounts/login",post({ test: "fixture" }));
  assert.equal(auth.status,200);
  assert.ok(auth.headers.get("Set-Cookie").includes("HttpOnly"));
  const put=await send("/api/library/charts?source=pc",{method:"POST",body:large,headers:{
    "content-type":"application/zip",authorization:"Bearer "+login,"x-storage-secret":key,"x-player":login,"x-adx-room-read":key
  }});
  assert.equal(put.status,200);
  assert.equal(put.headers.get("x-chart-storage"),"pc");
  assert.equal(sha(Buffer.from(await put.arrayBuffer())),sha(large));
  assert.equal(sha(calls[1].body),sha(large));
  assert.equal(calls[1].url,address+"/api/library/charts?source=pc");
  assert.equal(calls[1].headers.authorization,"Bearer "+login);
  for(const name of ["x-storage-secret","x-player","x-adx-room-read"])assert.equal(calls[1].headers[name],undefined);
  assert.equal((await send("/api/library/charts/revision")).status,502);
  const host = await (await send("/api/create", post({name:"owner"}))).json();
  const use=await send("/api/room/"+host.room.code+"/check",post({chartHash:source.hash,difficulty:1},host.token));
  assert.equal(use.headers.get("X-ADX-Reuse"),"library");
  assert.equal((await use.json()).song.chartHash,source.hash);
  assert.equal(calls.at(-1).headers["x-adx-room-read"],key);
  assert.equal(calls.at(-1).headers.authorization,undefined);
  assert.equal(calls.length,4);
  assert.equal(calls.at(-1).headers["x-adx-library-pick"],undefined);
  const other = await (await send("/api/create", post({name:"second"}))).json();
  const pick = await send("/api/room/"+other.room.code+"/check",post({
    chartHash:selected.hash,difficulty:1,librarySource:"server"
  },other.token));
  assert.equal(pick.headers.get("X-ADX-Reuse"),"library");
  assert.equal(calls.at(-1).headers["x-adx-library-pick"],"server");
  assert.equal(calls.at(-1).headers.authorization,undefined);
  const submit = post({username: "临时用户", password: randomBytes(12).toString("hex")});
  const result = await send("/api/accounts/register", { ...submit, headers: {
    "Content-Type": "application/json", "CF-Connecting-IP": "2001:db8::3",
    "X-Forwarded-For": "2001:db8::5", "X-ADX-Registration": "untrusted"
  } });
  assert.equal(result.status, 200);
  const { headers, body } = calls.at(-1);
  const proof = headers["x-adx-registration"];
  assert.equal(headers["x-forwarded-for"], undefined);
  assert.equal(headers["cf-connecting-ip"], undefined);
  assert.equal(registrationAddress("::1", proof, body, registrationKey), "2001:db8::3");
  assert.throws(() => registrationAddress("::1", proof, Buffer.from("{}"), registrationKey), { status: 400 });
  assert.throws(() => registrationAddress("::1", proof, body, key), { status: 400 });
  const path = "/api/bridge/room-stats";
  assert.equal((await send(path,post({}))).status,404);
  const download = await send("/api/room/" + host.room.code + "/package", {
    headers: { "X-Player": host.token, "X-Chart-Package": sha(source.data) }
  });
  assert.equal(sha(Buffer.from(await download.arrayBuffer())), sha(source.data));
  for (let i = 0; i < 80 && !calls.at(-1).url.endsWith(path); i++) await new Promise(r=>setTimeout(r,25));
  const last = calls.at(-1);
  assert.equal(last.url, address + path);
  const mac = createHmac("sha256", statsKey).update("adx-room-stats-v1\n").update(last.body).digest("hex");
  assert.equal(last.headers["x-adx-room-stats"], mac);
  assert.equal(last.headers.authorization, undefined);
  assert.equal(JSON.parse(last.body).kind, "package");
  assert.equal(JSON.parse(last.body).chart.chartHash, source.hash);
});
test("PC connector sees only a content hash, without account traffic or room identity", {timeout:20000}, async t => {
  const pcKey = randomBytes(32).toString("hex");
  const source = fixture();
  let messages = 0;
  const send = await runtime(t,{ PC_LINK_KEY:pcKey, LIBRARY_LINK_KEY:key, LIBRARY_ORIGIN:address },
    ()=>assert.fail("No network request expected"));
  const attach = (path,secret) => send(path,{headers:{Upgrade:"websocket","X-ADX-Library-Link":secret}});
  const route = "/api/chart-match";
  assert.equal((await attach(linkRoute,pcKey)).status,404);
  assert.equal((await attach(route,key)).status,404);
  const conn = await attach(route,pcKey);
  assert.equal(conn.status,101);
  const socket = conn.webSocket;
  socket.accept();
  t.after(()=>{try{socket.close(1000,"done");}catch{}});
  socket.addEventListener("message",e=>{
    const frame=JSON.parse(e.data);
    messages++;
    assert.deepEqual(frame,{id:frame.id,method:"GET",headers:{},length:0,path:"/api/bridge/room-package/"+source.hash});
    socket.send(JSON.stringify({id:frame.id,status:200,length:source.data.length,headers:{"content-type":"application/zip"}}));
    const body=Buffer.alloc(4+source.data.length);
    body.writeUInt32BE(frame.id);body.set(source.data,4);socket.send(body);
  });
  assert.equal((await send("/api/accounts/me")).status,503);
  assert.equal((await send("/api/library/charts")).status,503);
  assert.equal(messages,0);
  const created=await (await send("/api/create",post({name:"solo"}))).json();
  const endpoint="/api/room/"+created.room.code+"/check";
  const req={chartHash:source.hash,difficulty:1,librarySource:"pc"};
  assert.equal((await send(endpoint,post(req))).status,401);
  const result=await send(endpoint,post(req,created.token));
  assert.equal(result.headers.get("X-ADX-Reuse"),"pc");
  assert.equal((await result.json()).song.chartHash,source.hash);
  assert.equal(messages,1);
});

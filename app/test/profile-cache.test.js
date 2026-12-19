"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")
const exportsObject = {}
const source = fs.readFileSync(path.join(__dirname, "../src/components/account/profileCache.ts"), "utf8")
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
vm.runInNewContext(compiled, { exports: exportsObject })
const { readCachedProfile, writeCachedProfile } = exportsObject
const profile = { username: "alice", avatar_url: "https://example.test/alice.png", display_name: "Alice", showcase: ["10"] }
const storage = () => {
  const map = new Map()
  return { map, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) }
}
const plain = (value) => JSON.parse(JSON.stringify(value))

test("perfil persiste isolado pelo ID da conta e preserva campos opcionais", () => {
  const disk = storage()
  writeCachedProfile("account-a", profile, disk)
  assert.deepEqual(plain(readCachedProfile("account-a", disk)), profile)
  assert.equal(readCachedProfile("account-b", disk), null)
  assert.equal(readCachedProfile("", disk), null)
  writeCachedProfile("account-b", { username: "bob", avatar_url: null }, disk)
  assert.equal(readCachedProfile("account-b", disk).username, "bob")
  assert.equal(readCachedProfile("account-a", disk).display_name, "Alice")
})

test("cache aceita remoção de avatar e nunca persiste tokens ou campos extras", () => {
  const disk = storage()
  writeCachedProfile("account-a", { ...profile, access_token: "secret", session: { refresh_token: "secret" } }, disk)
  assert.doesNotMatch([...disk.map.values()].join(""), /secret|access_token|refresh_token|session/)
  writeCachedProfile("account-a", { ...profile, avatar_url: null, display_name: null, showcase: [] }, disk)
  assert.equal(readCachedProfile("account-a", disk).avatar_url, null)
  assert.equal(readCachedProfile("account-a", disk).display_name, null)
  assert.deepEqual(plain(readCachedProfile("account-a", disk).showcase), [])
})

test("cache inválido, versão desconhecida e identidade trocada são ignorados", () => {
  const disk = storage()
  writeCachedProfile("account-a", profile, disk)
  const key = [...disk.map.keys()][0]
  for (const value of [
    "{broken", "null", "[]", "x".repeat(400_001),
    JSON.stringify({ version: 2, userId: "account-a", profile }),
    JSON.stringify({ version: 1, userId: "account-b", profile }),
    ...[[], {}, null, { username: "a", avatar_url: {} }, { ...profile, showcase: [1] }, { ...profile, showcase: new Array(101).fill("a") }, { ...profile, summary: "a".repeat(32_769) }].map((bad) => JSON.stringify({ version: 1, userId: "account-a", profile: bad })),
  ]) {
    disk.map.set(key, value)
    assert.equal(readCachedProfile("account-a", disk), null)
  }
})

test("storage bloqueado ou quota esgotada não causam falha na inicialização", () => {
  const disk = { getItem() { throw Error("blocked") }, setItem() { throw Error("quota") } }
  assert.equal(readCachedProfile("account-a", disk), null)
  assert.doesNotThrow(() => writeCachedProfile("account-a", profile, disk))
  assert.equal(readCachedProfile("account-a"), null)
  assert.doesNotThrow(() => writeCachedProfile("account-a", profile))
})

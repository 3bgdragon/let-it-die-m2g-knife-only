'use strict';
const sharedLayers = require('./shared/layers');
const ownedFunctions = require('./shared/owned-functions');

const { configure, text: t } = require('./language');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const patch = require('./package-patch');
const embedded = require('./embedded');
const VERSION = require('./package.json').version;
const knownCombinations = require('./known-combinations.json').profiles;
const FILES = { upk: 'BrgGame/CookedPCConsole/BrgGame.upk', exe: 'Binaries/Win64/BrgGame-Steam.exe' };
const keys = Object.keys(FILES);
function gameRunning() {
  // Fail closed if process enumeration is unavailable. Never terminate a game.
  const output = execFileSync('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' });
  return output.toLowerCase().includes('brggame-steam.exe');
}
const readPair = game => sharedLayers.active(game)?sharedLayers.view(game,stage=>readPair(stage)):Object.fromEntries(keys.map(k => [k, fs.readFileSync(path.join(game, FILES[k]))]));
const hashes = pair => Object.fromEntries(keys.map(k => [k, patch.sha(pair[k])]));
const sameHashes = (a, b) => keys.every(k => a?.[k] === b?.[k]);
function buildPair(pair) {
  if(pair.upk.length>0x25&&[173671,173715,173769,173716,173723].includes(pair.upk.readUInt32LE(0x21))&&patch.sha(pair.upk)!=='02a5bb5286b2d05fa276443b2334220485ef290ceb3fa573b5138d847cbc391e'&&!knownCombinations.some(p=>p.sha256===patch.sha(pair.upk))&&!embedded.identify(pair.upk)){
    const upk=ownedFunctions.set(pair.upk,'m2g','BrgGame.upk','on');
    ownedFunctions.verifyTransition(pair.upk,upk,'m2g','BrgGame.upk');
    ownedFunctions.verifyOthers(pair.upk,upk,'m2g','BrgGame.upk');
    return {upk,exe:patch.linkExecutable(pair.exe,pair.upk,upk)};
  }
  if(knownCombinations.some(p=>p.sha256===patch.sha(pair.upk))){
    patch.linkExecutable(pair.exe,pair.upk,pair.upk);return pair;
  }
  const upk = embedded.identify(pair.upk) ? embedded.set(pair.upk, true) : patch.build(pair.upk);
  return { upk, exe: patch.linkExecutable(pair.exe, pair.upk, upk) };
}
function removePatchPair(pair) {
  if(pair.upk.length>0x25&&[173671,173715,173769,173716,173723].includes(pair.upk.readUInt32LE(0x21))&&!knownCombinations.some(p=>p.sha256===patch.sha(pair.upk))&&!embedded.identify(pair.upk)){
    const upk=ownedFunctions.set(pair.upk,'m2g','BrgGame.upk','off');
    ownedFunctions.verifyTransition(pair.upk,upk,'m2g','BrgGame.upk');
    ownedFunctions.verifyOthers(pair.upk,upk,'m2g','BrgGame.upk');
    return {upk,exe:patch.linkExecutable(pair.exe,pair.upk,upk)};
  }
  if (embedded.identify(pair.upk)) {
    const upk = embedded.set(pair.upk, false);
    return { upk, exe: patch.linkExecutable(pair.exe, pair.upk, upk) };
  }
  const profile = knownCombinations.find(p => p.sha256 === patch.sha(pair.upk));
  if (!profile) throw new Error(t('지원하지 않는 M2G 파일입니다. 선택 제거하지 않고 중단합니다.', 'Unsupported M2G file. Selective removal stopped.'));
  const upk = Buffer.from(pair.upk.subarray(0, profile.baseSize));
  for (const entry of profile.directory) Buffer.from(entry.hex, 'hex').copy(upk, entry.offset);
  if (patch.sha(upk) !== profile.baseSha256) throw new Error(t('M2G 제거 후 패키지 검증 실패', 'Package verification failed after M2G removal'));
  // Preserve the current EXE, including current warp/native changes. Update
  // only M2G's two UPK digests, after validating both old links.
  return { upk, exe: patch.linkExecutable(pair.exe, pair.upk, upk) };
}
function inspectStatus(pair, backupRecords = []) {
  // Read-only recognition: do not relax restore's exact-backup checks.
  // A known UPK still needs a valid two-entry EXE manifest link.
  patch.linkExecutable(pair.exe, pair.upk, pair.upk);
  const current = hashes(pair);
  if(pair.upk.length>0x25&&[173671,173715,173769,173716,173723].includes(pair.upk.readUInt32LE(0x21))){
    return {applied:ownedFunctions.inspect(pair.upk,'m2g','BrgGame.upk')==='on',exactBackup:false,combination:null};
  }
  const matchingBackup = backupRecords.some(({ record }) => record.state !== 'restored' && record.operation !== 'remove' && sameHashes(record.after, current));
  const newer = embedded.identify(pair.upk);
  if (newer) return { applied: newer.enabled, exactBackup: matchingBackup, combination: newer.profile };
  const exactBackup = backupRecords.some(({ record }) => record.state !== 'restored' && record.operation !== 'remove' && sameHashes(record.after, current));
  const combination = knownCombinations.find(p => p.sha256 === current.upk);
  if (exactBackup || combination) return { applied: true, exactBackup, combination: combination || null };
  buildPair(pair);
  return { applied: false, exactBackup: false, combination: null };
}
function writeExclusive(file, data) {
  const fd = fs.openSync(file, 'wx');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function saveRecord(folder, record) {
  const pending = path.join(folder, `record-${randomUUID()}.pending`);
  writeExclusive(pending, JSON.stringify(record, null, 2));
  fs.renameSync(pending, path.join(folder, 'record.json'));
}
function replacePair(game, before, after, { running = gameRunning, replace = fs.renameSync } = {}) {
  if (running()) throw new Error(t('게임을 완전히 종료하세요.', 'Close the game completely.'));
  const beforeHashes = hashes(before), afterHashes = hashes(after);
  if (!sameHashes(hashes(readPair(game)), beforeHashes)) throw new Error(t('작업 중 게임 파일이 변경됐습니다.', 'Game files changed during the operation.'));
  const suffix = `.m2g-${randomUUID()}.tmp`, staged = {}, installed = [];
  try {
    for (const key of keys) {
      const temporary = path.join(game, FILES[key]) + suffix;
      // Register only after exclusive open succeeds: never delete an existing file.
      const fd = fs.openSync(temporary, 'wx'); staged[key] = temporary;
      try { fs.writeFileSync(fd, after[key]); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      if (patch.sha(fs.readFileSync(temporary)) !== afterHashes[key]) throw new Error(t('임시 파일 검증 실패', 'Temporary file verification failed'));
    }
    if (running() || !sameHashes(hashes(readPair(game)), beforeHashes)) throw new Error(t('설치 직전 게임 실행/파일 변경 감지', 'Game launch or file change detected before installation'));
    for (const key of keys) {
      replace(staged[key], path.join(game, FILES[key])); installed.push(key);
    }
    if (!sameHashes(hashes(readPair(game)), afterHashes)) throw new Error(t('설치 후 검증 실패', 'Post-installation verification failed'));
  } catch (error) {
    for (const key of installed.reverse()) {
      const destination = path.join(game, FILES[key]);
      if (patch.sha(fs.readFileSync(destination)) !== afterHashes[key]) throw new Error(t('외부 파일 변경: 자동 복원 중단. 전용 백업을 보존했습니다.', 'External file change: automatic rollback stopped. The backup has been preserved.'), { cause: error });
      const rollback = destination + suffix + '.rollback';
      writeExclusive(rollback, before[key]); fs.renameSync(rollback, destination);
    }
    throw error;
  } finally {
    for (const file of Object.values(staged)) if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}
function apply(game, backupRoot, { running = gameRunning, builder = buildPair, operation = 'apply' } = {}) {
  if(sharedLayers.active(game)){
    const tx=sharedLayers.transact(game,'m2g',stage=>({result:apply(stage,process.env.LID_SHARED_STAGE_BACKUP,{running,builder,operation})}),{checkRunning:running});
    return tx.backup;
  }
  if (running()) throw new Error(t('게임을 완전히 종료하세요.', 'Close the game completely.'));
  const before = readPair(game), after = builder(before);
  if(before.upk.length>0x25&&[173671,173715,173769,173716,173723].includes(before.upk.readUInt32LE(0x21))){
    ownedFunctions.verifyTransition(before.upk,after.upk,'m2g','BrgGame.upk');
    ownedFunctions.verifyOthers(before.upk,after.upk,'m2g','BrgGame.upk');
  }
  if(sameHashes(hashes(before),hashes(after))){
    if(running()||!sameHashes(hashes(readPair(game)),hashes(before)))throw Error(t('동일 설정 확인 중 게임 실행/파일 변경 감지','Game launch/file change during no-op verification'));
    return null;
  }
  const now = new Date(), pad = n => String(n).padStart(2, '0');
  // Same sortable local-time prefix as v1.0.0 Python backups.
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const folder = path.join(backupRoot, `${stamp}-${BigInt(Date.now()) * 1000000n}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(backupRoot, { recursive: true }); fs.mkdirSync(folder);
  for (const key of keys) {
    const file = path.join(folder, key + '.bak');
    writeExclusive(file, before[key]);
    if (patch.sha(fs.readFileSync(file)) !== patch.sha(before[key])) throw new Error(t('백업 검증 실패', 'Backup verification failed'));
  }
  const record = { version: 1, game: path.resolve(game), operation, state: 'prepared', before: hashes(before), after: hashes(after) };
  saveRecord(folder, record);
  replacePair(game, before, after, { running });
  record.state = 'applied'; saveRecord(folder, record);
  return folder;
}
function remove(game, backupRoot, { running = gameRunning } = {}) {
  return apply(game, backupRoot, { running, builder: removePatchPair, operation: 'remove' });
}
const canonical = value => path.resolve(value).toLowerCase();
function records(game, backupRoot) {
  const result = sharedLayers.backups(game,'m2g').map(folder=>{const r=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json'),'utf8'));return {folder,record:{state:r.status,game:r.game,operation:'shared',shared:true,before:{upk:r.before[1],exe:r.before[0]},after:{upk:r.after[1],exe:r.after[0]}}};});
  if (!fs.existsSync(backupRoot)) return result;
  for (const item of fs.readdirSync(backupRoot, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    const folder = path.join(backupRoot, item.name), file = path.join(folder, 'record.json');
    if (!fs.existsSync(file)) continue;
    const record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (record.version === 1 && typeof record.game === 'string' && canonical(record.game) === canonical(game)) {
      if (!['prepared', 'applied', 'restored'].includes(record.state) || !keys.every(k => /^[a-f0-9]{64}$/.test(record.before?.[k]) && /^[a-f0-9]{64}$/.test(record.after?.[k]))) throw new Error(t(`백업 기록 형식 오류: ${file}`, `Invalid backup record: ${file}`));
      result.push({ folder, record });
    }
  }
  return result;
}
function restore(game, backupRoot, { running = gameRunning } = {}) {
  const shared=sharedLayers.backups(game,'m2g').find(f=>JSON.parse(fs.readFileSync(path.join(f,'manifest.json'),'utf8')).status==='applied');
  if(shared)return sharedLayers.restore(game,shared,{checkRunning:running}).backupPath;
  if(sharedLayers.active(game))throw Error(t('공통 레이어가 활성화된 상태에서는 구형 전체 백업을 덮어쓰지 않습니다. M2G만 제거하거나 공통 백업을 사용하세요.','Legacy full restore is blocked while shared layers are active. Remove M2G only or use a shared backup.'));
  if (running()) throw new Error(t('게임을 완전히 종료하세요.', 'Close the game completely.'));
  const current = readPair(game), currentHashes = hashes(current);
  for (const { folder, record } of records(game, backupRoot)) {
    if (record.state === 'restored') continue;
    const interruptedOwnWrite = record.state === 'prepared' && keys.every(k => [record.before[k], record.after[k]].includes(currentHashes[k]));
    if (!interruptedOwnWrite && !sameHashes(record.before, currentHashes) && !sameHashes(record.after, currentHashes)) throw new Error(t('패치 이후 다른 도구/업데이트가 파일을 변경했습니다. 전체 백업으로 덮어쓰지 않고 중단합니다. M2G만 없애려면 메뉴 4번 M2G만 제거 또는 remove 명령을 사용하세요.', 'Another tool or update changed files after patching. Full restore blocked to avoid overwriting changes. Use menu 4 or the remove command to remove only M2G.'));
    const original = Object.fromEntries(keys.map(k => [k, fs.readFileSync(path.join(folder, k + '.bak'))]));
    if (!sameHashes(hashes(original), record.before)) throw new Error(t('백업이 손상됐습니다.', 'The backup is corrupted.'));
    replacePair(game, current, original, { running });
    record.state = 'restored'; saveRecord(folder, record);
    return folder;
  }
  throw new Error(t('이 게임 경로의 복원 가능한 전용 백업이 없습니다. 기존 버전의 backups 폴더를 함께 옮기세요.', 'No restorable backup for this game path. Copy the backups folder from the previous tool version.'));
}
function detectGame() {
  const steamRoots = [path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Steam')];
  try {
    const registry = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const match = registry.match(/SteamPath\s+REG_SZ\s+(.+)/i);
    if (match) steamRoots.unshift(match[1].trim());
  } catch { /* Manual path and default Steam location remain available. */ }
  const roots = [...steamRoots];
  for (const steam of steamRoots) {
    const file = path.join(steam, 'steamapps/libraryfolders.vdf');
    if (fs.existsSync(file)) for (const match of fs.readFileSync(file, 'utf8').matchAll(/"path"\s+"([^"]+)"/g)) roots.push(match[1].replace(/\\\\/g, '\\'));
  }
  for (const root of new Set(roots)) {
    const game = path.join(root, 'steamapps/common/LET IT DIE');
    if (keys.every(k => fs.existsSync(path.join(game, FILES[k])))) return path.resolve(game);
  }
  return null;
}
async function main(argv = process.argv.slice(2)) {
  argv = configure(argv, __dirname);
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    version: { type: 'boolean' }, help: { type: 'boolean' }, yes: { type: 'boolean' }, game: { type: 'string' }, output: { type: 'string' },
  } });
  if (values.version) { console.log(VERSION); return; }
  if (values.help) { console.log(t('node tool.js [status|trial|apply|remove|restore] [--game "게임 설치 폴더"] [--yes]\nremove: M2G만 제거 (현재 워프/가드 유지)\nrestore: 최신 전체 백업 복원\ntrial: --output "새 출력 폴더" 필수', 'node tool.js [status|trial|apply|remove|restore] [--game "installation folder"] [--yes] [--lang ko|en]\nremove: remove only M2G (preserve current warp/guard)\nrestore: restore latest full backup\ntrial: requires --output "new output folder"')); return; }
  if (positionals.length > 1 || (positionals.length && !['status', 'trial', 'apply', 'remove', 'restore'].includes(positionals[0]))) throw new Error(t('지원하지 않는 명령입니다. --help로 확인하세요.', 'Unsupported command. See --help.'));
  let input, lines;
  async function ask(prompt) {
    if (!input) { input = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity }); lines = input[Symbol.asyncIterator](); }
    process.stdout.write(prompt);
    const line = await lines.next();
    if (line.done) throw new Error(t('입력이 종료됐습니다.', 'Input ended.'));
    return line.value.trim();
  }
  try {
    let command = positionals[0];
    const game = await require('./game-path').choose({input:values.game,detect:detectGame,files:Object.values(FILES),ask,interactive:!command||Boolean(process.stdin.isTTY),t});
    const backupRoot = path.join(__dirname, 'backups');
    if (!command) {
      console.log(t(`\nM2G 나이프 전용 모드 ${VERSION} · Node.js\n게임: ${game}`, `\nM2G Knife-Only Mod ${VERSION} · Node.js\nGame: ${game}`));
      console.log(t('플레이어 일반 사격만 나이프로 변경. 레이지·AI·피해 배율·비용 유지.', 'Only normal player shots become knives. Rage, AI, damage multipliers and costs are unchanged.'));
      console.log(t('조준 룰렛 그림은 그대로지만 실제 사격은 나이프입니다.', 'The aiming roulette is unchanged visually, but actual shots fire knives.'));
      console.log(t('M2G만 없애려면 4번. 다른 패치를 이후 변경했다면 전체 백업 복원은 차단됩니다.', 'Choose 4 to remove only M2G. Full restore is blocked if other patches changed the files later.'));
      console.log(t('1. 상태 확인\n2. 적용\n3. 최신 전체 백업 복원\n4. M2G만 제거 (현재 워프·가드 유지)\n0. 종료', '1. Status\n2. Apply\n3. Restore latest full backup\n4. Remove only M2G (preserve current warp/guard)\n0. Exit'));
      const choice = await ask(t('선택: ', 'Select: '));
      if (choice === '0') return;
      command = { 1: 'status', 2: 'apply', 3: 'restore', 4: 'remove' }[choice];
      if (!command) throw new Error(t('잘못된 선택', 'Invalid selection'));
    }
    if (command === 'status') {
      const status = inspectStatus(readPair(game), records(game, backupRoot));
      if (status.applied) {
        console.log(t('나이프 전용 적용됨.', 'Knife-only mode applied.') + (status.combination?.warp ? t(' 워프 함께 적용됨.', ' Warp is also applied.') : ''));
        if (!status.exactBackup) console.log(t('현재 파일과 정확히 일치하는 적용 백업은 없습니다. M2G만 제거는 메뉴 4번을 사용하세요. 전체 백업 복원 안전장치는 유지됩니다.', 'No applied backup exactly matches the current files. Use menu 4 to remove only M2G. Full-restore safety checks remain active.'));
      } else console.log(t('지원되는 M2G 함수/실행 파일 해시 연결 확인. 현재 미적용.', 'Supported M2G functions and executable hash links verified. Not currently applied.'));
    } else if (command === 'trial') {
      if (!values.output) throw new Error(t('trial은 --output "새 출력 폴더"가 필요합니다.', 'trial requires --output "new output folder".'));
      const before = readPair(game), after = buildPair(before), output = path.resolve(values.output);
      fs.mkdirSync(output);
      for (const key of keys) writeExclusive(path.join(output, path.basename(FILES[key])), after[key]);
      if (!sameHashes(hashes(readPair(game)), hashes(before))) throw new Error(t('검증 중 원본이 변경됐습니다.', 'Original files changed during verification.'));
      console.log(t(`복사본 생성 완료: ${output}\n원본 게임은 변경하지 않았습니다.`, `Copies created: ${output}\nOriginal game files were not changed.`));
    } else {
      if (!values.yes && !['y', 'yes'].includes((await ask(t(`게임 종료 후 실행하세요. ${command} 진행? (y/N): `, `Close the game first. Proceed with ${command}? (y/N): `))).toLowerCase())) return;
      console.log(t('파일 검증 및 처리 중입니다. 창을 닫지 마세요.', 'Verifying and processing files. Do not close this window.'));
      const folder = command === 'apply' ? apply(game, backupRoot) : command === 'remove' ? remove(game, backupRoot) : restore(game, backupRoot);
      console.log(folder?t(`${command} 완료. 백업: ${folder}`, `${command} completed. Backup: ${folder}`):t('이미 선택한 상태입니다. 파일 변경과 새 백업을 생략했습니다.','Already in the selected state. No files changed and no new backup created.'));
    }
  } finally { input?.close(); }
}
if (require.main === module) main().catch(error => {
  console.error(t(`오류: ${error.message}`, `Error: ${error.message}`));
  if (['EACCES', 'EPERM'].includes(error.code)) console.error(t('파일 접근이 거부되었습니다. 게임을 종료하고 관리자 권한 터미널을 사용하세요.', 'File access denied. Close the game and use an administrator terminal.'));
  process.exitCode = 1;
});
module.exports = { VERSION, FILES, gameRunning, readPair, hashes, buildPair, removePatchPair, inspectStatus, saveRecord, replacePair, apply, remove, records, restore, detectGame, main };

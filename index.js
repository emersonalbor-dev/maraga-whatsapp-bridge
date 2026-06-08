/**
 * Maraga WhatsApp Bridge
 * Conecta WhatsApp vía QR (Baileys) → Mara AI (Railway FastAPI)
 */

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys'
import express from 'express'
import qrcode from 'qrcode'
import fetch from 'node-fetch'
import pino from 'pino'

// ── Config ────────────────────────────────────────────────────────────────────
const PORT      = process.env.PORT || 3000
const BRAIN_URL = process.env.BRAIN_URL || 'https://maraga-whatsapp-agent-production.up.railway.app'
const AUTH_DIR  = process.env.AUTH_DIR  || './auth_state'

const log = pino({ level: 'warn' })  // silencia logs de Baileys
const app = express()
app.use(express.json())

// CORS abierto para el dashboard
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Headers', '*')
  next()
})

// ── Estado global ─────────────────────────────────────────────────────────────
let currentQR   = null
let isConnected = false
let sock        = null
const recentChats = new Map()   // phone → { telefono, ultimo_mensaje, role, timestamp, pendiente }

// ── WhatsApp ──────────────────────────────────────────────────────────────────
async function startWhatsApp() {
  const { version } = await fetchLatestBaileysVersion()
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)

  sock = makeWASocket({
    version,
    auth: state,
    logger: log,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      currentQR   = qr
      isConnected = false
      console.log('📱 QR listo — escanea en /qr')
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      const reconnect = code !== DisconnectReason.loggedOut
      console.log(`🔌 Conexión cerrada (${code}) — reconectando: ${reconnect}`)
      if (reconnect) setTimeout(startWhatsApp, 5000)
      else { isConnected = false; currentQR = null }
    }
    if (connection === 'open') {
      currentQR   = null
      isConnected = true
      console.log('✅ WhatsApp conectado!')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (msg.key.fromMe) continue                        // ignorar propios
      const jid = msg.key.remoteJid
      if (jid.endsWith('@g.us')) continue                 // ignorar grupos

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption || ''

      if (!text.trim()) continue

      const phone = jid.replace('@s.whatsapp.net', '')
      console.log(`📨 [${phone}]: ${text.slice(0, 60)}`)

      // Guardar como pendiente
      recentChats.set(phone, {
        telefono:       phone,
        ultimo_mensaje: text.slice(0, 120),
        role:           'user',
        timestamp:      new Date().toISOString(),
        pendiente:      true,
      })

      // Llamar al cerebro de Mara
      try {
        const res = await fetch(`${BRAIN_URL}/api/chat`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ mensaje: text, usuario: phone }),
          signal:  AbortSignal.timeout(45_000),
        })
        const data     = await res.json()
        const respuesta = data.respuesta || 'Lo siento, hubo un error. Intenta de nuevo.'

        await sock.sendMessage(jid, { text: respuesta })

        recentChats.set(phone, {
          telefono:       phone,
          ultimo_mensaje: respuesta.slice(0, 120),
          role:           'assistant',
          timestamp:      new Date().toISOString(),
          pendiente:      false,
        })
        console.log(`✅ Respuesta enviada a ${phone}`)
      } catch (e) {
        console.error(`❌ Error respondiendo a ${phone}: ${e.message}`)
      }
    }
  })
}

// ── API Endpoints ─────────────────────────────────────────────────────────────
app.get('/', (_, res) =>
  res.json({ status: 'ok', connected: isConnected, service: 'Maraga WhatsApp Bridge' })
)

app.get('/qr', async (_, res) => {
  if (isConnected) {
    return res.send(`<!DOCTYPE html><html><head><title>Mara — Conectada</title></head>
<body style="font-family:'Helvetica Neue',sans-serif;background:#f0f9f4;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="background:#fff;border-radius:20px;padding:48px 40px;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,.1);max-width:360px">
  <div style="font-size:56px">✅</div>
  <h2 style="color:#1D9E75;margin:12px 0 8px">WhatsApp Conectado</h2>
  <p style="color:#666;font-size:14px">Mara está activa y recibiendo mensajes.</p>
</div></body></html>`)
  }

  if (!currentQR) {
    return res.send(`<!DOCTYPE html><html><head><title>Iniciando…</title>
<meta http-equiv="refresh" content="3"></head>
<body style="font-family:sans-serif;text-align:center;padding:60px">
<h2>Iniciando conexión…</h2><p style="color:gray">Recargando automáticamente…</p>
</body></html>`)
  }

  try {
    const qrImg = await qrcode.toDataURL(currentQR, { width: 300, margin: 2 })
    res.send(`<!DOCTYPE html>
<html><head>
  <title>Mara — Escanea QR</title>
  <meta http-equiv="refresh" content="30">
  <style>
    *{box-sizing:border-box}
    body{font-family:'Helvetica Neue',sans-serif;background:#f0f9f4;display:flex;
         align-items:center;justify-content:center;min-height:100vh;margin:0}
    .card{background:#fff;border-radius:20px;padding:40px;text-align:center;
          box-shadow:0 8px 32px rgba(0,0,0,.1);max-width:380px;width:100%}
    h2{color:#1D9E75;margin-top:0}
    img{border-radius:12px;border:4px solid #1D9E75;width:280px;height:280px}
    .steps{text-align:left;font-size:13px;color:#555;line-height:1.7;margin:16px 0}
    .note{color:#aaa;font-size:12px;margin-top:12px}
  </style>
</head><body>
<div class="card">
  <h2>🤳 Conectar Mara a WhatsApp</h2>
  <img src="${qrImg}" alt="QR Code">
  <div class="steps">
    <b>Cómo escanear:</b><br>
    1. Abre WhatsApp en tu teléfono<br>
    2. Ve a <b>Dispositivos vinculados</b><br>
    3. Toca <b>Vincular un dispositivo</b><br>
    4. Escanea este QR
  </div>
  <p class="note">El QR se actualiza automáticamente cada 30s</p>
</div>
</body></html>`)
  } catch (e) {
    res.status(500).send('Error generando QR')
  }
})

app.get('/api/chats/whatsapp', (_, res) => {
  const chats = [...recentChats.values()]
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .slice(0, 20)
  res.json({
    chats,
    total:      chats.length,
    pendientes: chats.filter(c => c.pendiente).length,
    connected:  isConnected,
  })
})

app.get('/status', (_, res) =>
  res.json({ connected: isConnected, chats: recentChats.size })
)

// ── Arranque ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Maraga WhatsApp Bridge → puerto ${PORT}`)
  console.log(`   QR: abrir /qr para escanear`)
  startWhatsApp()
})

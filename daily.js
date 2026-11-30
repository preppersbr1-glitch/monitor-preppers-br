// Daily Preppers — caixa de inscrição (as 5 notícias do dia por e-mail, às 7h)
// Uso: <div id="daily-box"></div> + <script src="daily.js" defer></script>
//  - Sem login: formulário de e-mail → o Worker manda um e-mail de confirmação.
//  - Página Membros: chama PBRDaily.mostrar(usuarioFirebase) → assinar/cancelar com um toque.
(function () {
  var API = 'https://preppers-pagamentos.preppersbr1.workers.dev';
  var user = null, estado = null, abertoEm = Date.now(), ocupado = false;

  var css = document.createElement('style');
  css.textContent =
    '#daily-box{margin:0 0 16px}' +
    '.pdy{max-width:1100px;margin:0 auto;box-sizing:border-box;border:1px solid #1a3d2a;border-left:3px solid #00ff88;border-radius:6px;padding:18px 20px;' +
      'background:linear-gradient(110deg,rgba(0,255,136,.06),rgba(10,22,16,.95) 55%);font-family:Rajdhani,system-ui,sans-serif;color:#c8fce8;display:flex;gap:16px;align-items:center;flex-wrap:wrap}' +
    '.pdy *{box-sizing:border-box}' +
    '.pdy-ic{font-size:34px;flex:none}' +
    '.pdy-tx{flex:1 1 260px;min-width:0}' +
    '.pdy-tx b{display:block;font-family:Orbitron,sans-serif;font-size:14px;letter-spacing:2px;color:#00ff88}' +
    '.pdy-tx span{display:block;font-size:16px;line-height:1.45;color:#a9dcc4;margin-top:3px}' +
    '.pdy-f{display:flex;gap:8px;flex:1 1 320px;flex-wrap:wrap}' +
    '.pdy-f input{flex:1 1 180px;min-width:0;background:#050a08;border:1px solid #1a3d2a;color:#c8fce8;font-family:inherit;font-size:16px;padding:11px 12px;border-radius:4px;outline:none}' +
    '.pdy-f input:focus{border-color:#00cc6a}' +
    '.pdy-b{font-family:Orbitron,sans-serif;font-size:12px;font-weight:700;letter-spacing:1.5px;padding:12px 16px;border-radius:4px;cursor:pointer;border:1px solid #00cc6a;background:#00ff88;color:#000;white-space:nowrap}' +
    '.pdy-b.g{background:none;color:#8fc4a9;border-color:#1a3d2a}' +
    '.pdy-b:disabled{opacity:.5;cursor:default}' +
    '.pdy-msg{flex:1 1 100%;font-family:"Share Tech Mono",monospace;font-size:13px;line-height:1.5;min-height:1px}' +
    '.pdy-hp{position:absolute!important;left:-9999px;width:1px;height:1px;overflow:hidden}';
  document.head.appendChild(css);

  function $(id) { return document.getElementById(id); }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function msg(t, cor) { var m = $('pdy-msg'); if (m) { m.style.color = cor || '#8fc4a9'; m.innerHTML = t; } }
  function chamar(rota, corpo, comLogin) {
    var p = comLogin && user ? user.getIdToken() : Promise.resolve(null);
    return p.then(function (tk) {
      var h = { 'Content-Type': 'application/json' }; if (tk) h.Authorization = 'Bearer ' + tk;
      return fetch(API + rota, { method: 'POST', headers: h, body: JSON.stringify(corpo || {}) });
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.erro || 'Erro ' + r.status); return j; }); })
      .catch(function (e) { if (/Failed to fetch|NetworkError|Load failed/i.test(e.message)) throw new Error('Sem conexão. Tente de novo.'); throw e; });
  }
  var CAB = '<div class="pdy-ic" aria-hidden="true">📰</div><div class="pdy-tx"><b>DAILY PREPPERS</b><span>Todo dia às 7h, as <b style="display:inline;font:inherit;color:#fff;letter-spacing:0">5 notícias que importam</b> para quem se prepara: desastres, clima, apagões, crises e saúde. Grátis.</span></div>';

  function desenhar() {
    var box = $('daily-box'); if (!box) return;
    if (user) {
      if (!estado) { box.innerHTML = '<div class="pdy">' + CAB + '<div class="pdy-msg" id="pdy-msg">▋ Carregando...</div></div>'; return; }
      box.innerHTML = '<div class="pdy">' + CAB + '<div class="pdy-f">' +
        (estado.inscrito ? '<button class="pdy-b g" type="button" id="pdy-sair">CANCELAR O DAILY</button>' : '<button class="pdy-b" type="button" id="pdy-entrar">📰 QUERO RECEBER TODO DIA</button>') +
        '</div><div class="pdy-msg" id="pdy-msg">' + (estado.inscrito ? '✅ Você recebe o Daily Preppers todo dia às 7h em <b>' + esc(estado.email) + '</b>.' : 'Chega no e-mail da sua conta: <b>' + esc(estado.email) + '</b>.') + '</div></div>';
      var be = $('pdy-entrar'), bs = $('pdy-sair');
      if (be) be.onclick = function () { acao('/daily/inscrever', be); };
      if (bs) bs.onclick = function () { acao('/daily/cancelar', bs); };
      return;
    }
    box.innerHTML = '<form class="pdy" id="pdy-form" novalidate>' + CAB + '<div class="pdy-f">' +
      '<input id="pdy-email" type="email" placeholder="seu@email.com" autocomplete="email" aria-label="Seu e-mail" required>' +
      '<label class="pdy-hp" aria-hidden="true">Site<input id="pdy-site" tabindex="-1" autocomplete="off"></label>' +
      '<button class="pdy-b" type="submit" id="pdy-env">RECEBER ▸</button></div><div class="pdy-msg" id="pdy-msg"></div></form>';
    $('pdy-form').onsubmit = function (e) {
      e.preventDefault(); if (ocupado) return;
      var email = $('pdy-email').value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) return msg('Digite um e-mail válido.', '#ff6b6b');
      ocupado = true; var b = $('pdy-env'); b.disabled = true; msg('Enviando...');
      chamar('/daily/inscrever', { email: email, site: $('pdy-site').value, tempo: Date.now() - abertoEm }).then(function (j) {
        msg(j.jaInscrito ? '✅ Este e-mail já recebe o Daily Preppers.' : '📩 Quase lá! Enviamos um e-mail para <b>' + esc(email) + '</b>: toque em <b>CONFIRMAR INSCRIÇÃO</b> (veja também o spam e a aba Promoções).', '#00ff88');
        $('pdy-email').value = '';
      }).catch(function (x) { msg('⚠️ ' + esc(x.message), '#ff6b6b'); }).then(function () { ocupado = false; b.disabled = false; });
    };
  }
  function acao(rota, b) {
    b.disabled = true; msg('Salvando...');
    chamar(rota, {}, true).then(function (j) {
      estado = { inscrito: rota === '/daily/inscrever' ? true : !!j.inscrito, email: j.email || (estado && estado.email) || '' };
      if (rota === '/daily/inscrever') estado.inscrito = true;
      desenhar();
      msg(estado.inscrito ? '✅ Inscrição feita! O primeiro Daily Preppers chega amanhã às 7h.' : 'Daily Preppers cancelado. Volte quando quiser.', estado.inscrito ? '#00ff88' : '#ffb300');
    }).catch(function (x) { b.disabled = false; msg('⚠️ ' + esc(x.message), '#ff6b6b'); });
  }

  window.PBRDaily = {
    mostrar: function (u) {
      if ((u && user && u.uid === user.uid) || (!u && !user && $('daily-box') && $('daily-box').innerHTML)) return;
      user = u || null; estado = null; desenhar();
      if (!user) return;
      chamar('/daily/estado', {}, true).then(function (j) { estado = j; desenhar(); })
        .catch(function (e) { estado = { inscrito: false, email: user.email || '' }; desenhar(); msg('⚠️ ' + esc(e.message), '#ff6b6b'); });
    }
  };
  function iniciar() { if (!user && $('daily-box') && !$('daily-box').innerHTML) desenhar(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})();

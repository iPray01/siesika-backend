const express = require('express');
const cors = require('cors');
require('dotenv').config();

const authRoutes = require('../routes/authRoutes');
const userRoutes = require('../routes/userRoutes');
const adminRoutes = require('../routes/adminRoutes');

const app = express();

app.use(cors());
app.use(express.json());

// Professional HTML Interface for the API Root
app.get('/api/v1', (req, res) => {
  if (req.headers.accept && !req.headers.accept.includes('text/html')) {
    return res.status(200).json({
      status: 'operational',
      service: 'SieSika Core Engine',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development'
    });
  }

  const origin = `${req.protocol}://${req.get('host')}`;

  const methodBadge = {
    GET: 'bg-brand-primary text-white',
    POST: 'bg-brand-success text-white',
    PUT: 'bg-brand-accent text-brand-primary',
    PATCH: 'bg-brand-accent text-brand-primary',
  };

  const methodAccent = {
    GET: 'border-brand-primary',
    POST: 'border-brand-success',
    PUT: 'border-brand-accent',
    PATCH: 'border-brand-accent',
  };

  const authStyle = {
    Public: 'text-slate-500',
    'Bearer Token': 'text-brand-primary',
    'Super Admin': 'text-brand-accent',
  };

  const buildCurl = (ep) => {
    const lines = [`curl -X ${ep.method} '${origin}/api/v1${ep.path}'`];
    if (ep.auth !== 'Public') {
      lines.push(`  -H 'Authorization: Bearer <token>'`);
    }
    if (ep.body) {
      lines.push(`  -H 'Content-Type: application/json'`);
      lines.push(`  -d '${JSON.stringify(ep.body)}'`);
    }
    return lines.join(' \\\n');
  };

  const sections = [
    {
      title: 'Authentication',
      note: 'Public endpoints for account creation, session issuance, and password recovery.',
      endpoints: [
        {
          method: 'POST',
          path: '/auth/register',
          auth: 'Public',
          description: 'Register a new user. Account is created with is_approved = false until a Super Admin approves it.',
          body: { full_name: 'Ama Owusu', phone_number: '0551234567', momo_network: 'MTN', password: 'SecurePass123' },
        },
        {
          method: 'POST',
          path: '/auth/login',
          auth: 'Public',
          description: 'Validate credentials and return a JWT bearer token.',
          body: { phone_number: '0551234567', password: 'SecurePass123' },
        },
        {
          method: 'POST',
          path: '/auth/forgot-password',
          auth: 'Public',
          description: 'Generate a 6-character OTP and deliver it by SMS (or log it to console in SMS_SANDBOX_MODE).',
          body: { phone_number: '0551234567' },
        },
        {
          method: 'POST',
          path: '/auth/reset-password',
          auth: 'Public',
          description: 'Validate the OTP and set a new password.',
          body: { phone_number: '0551234567', otp: '7F3D9A', new_password: 'NewSecurePass456' },
        },
        {
          method: 'POST',
          path: '/auth/logout',
          auth: 'Bearer Token',
          description: 'Stateless logout acknowledgement. The client is responsible for discarding the token.',
          body: null,
        },
      ],
    },
    {
      title: 'User Profile',
      note: 'Authenticated access to the caller’s own account.',
      endpoints: [
        {
          method: 'GET',
          path: '/users/me',
          auth: 'Bearer Token',
          description: 'Fetch the authenticated user’s profile.',
          body: null,
        },
        {
          method: 'PUT',
          path: '/users/me',
          auth: 'Bearer Token',
          description: 'Update the authenticated user’s profile. All fields optional — provide at least one.',
          body: { full_name: 'Ama Owusu', momo_network: 'VODAFONE', phone_number: '0551234567' },
        },
      ],
    },
    {
      title: 'Admin',
      note: 'Super Admin only. Minimal approval gate shipped in Sprint 01 — full admin operations land in Sprint 05.',
      endpoints: [
        {
          method: 'GET',
          path: '/admin/users/pending',
          auth: 'Super Admin',
          description: 'List users awaiting approval before they can transact.',
          body: null,
        },
        {
          method: 'PATCH',
          path: '/admin/users/:id/approve',
          auth: 'Super Admin',
          description: 'Approve a registered user, setting is_approved = true.',
          body: null,
          note: 'No request body — the user id is passed as a path parameter.',
        },
      ],
    },
  ];

  const renderEndpoint = (ep) => {
    const hasBody = !!ep.body;
    const hasPathParam = ep.path.includes(':');

    return `
        <article class="mt-5 bg-white border border-slate-200 border-l-4 ${methodAccent[ep.method]} rounded-sm overflow-hidden">
          <div class="p-5">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span class="inline-block text-[11px] font-bold uppercase tracking-wider rounded-sm px-2.5 py-1 ${methodBadge[ep.method]}">${ep.method}</span>
              <span class="font-mono text-sm font-semibold text-brand-primary">${ep.path}</span>
              <span class="ml-auto text-[11px] font-semibold uppercase tracking-wider ${authStyle[ep.auth]}">${ep.auth}</span>
            </div>
            <p class="mt-2 text-sm text-slate-600 max-w-3xl">${ep.description}</p>
            ${ep.note ? `<p class="mt-1 text-xs text-slate-400 font-mono">${ep.note}</p>` : ''}
          </div>

          <div class="border-t border-slate-200 bg-slate-50" data-endpoint data-method="${ep.method}" data-auth="${ep.auth}" data-path="${ep.path}">
            <div class="flex text-[11px] font-bold uppercase tracking-wider border-b border-slate-200">
              <button type="button" data-tab="curl" class="px-4 py-2 text-brand-primary border-b-2 border-brand-primary -mb-px">cURL</button>
              <button type="button" data-tab="try" class="px-4 py-2 text-slate-400 border-b-2 border-transparent -mb-px">Try it</button>
              <button type="button" data-tab="response" class="px-4 py-2 text-slate-400 border-b-2 border-transparent -mb-px">Response</button>
            </div>

            <div data-panel="curl" class="p-4">
              <pre class="bg-brand-primary text-slate-100 rounded-sm p-4 text-xs leading-relaxed overflow-x-auto"><code>${buildCurl(ep)}</code></pre>
            </div>

            <div data-panel="try" class="p-4 hidden space-y-3">
              ${hasPathParam ? `
              <div>
                <label class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Path</label>
                <input type="text" data-role="path" value="${ep.path}" class="w-full bg-white border border-slate-300 rounded-sm px-2 py-1.5 text-xs font-mono text-brand-primary" />
                <p class="mt-1 text-[10px] text-slate-400">Replace the :id segment with a real user id.</p>
              </div>` : ''}
              ${hasBody ? `
              <div>
                <label class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Request Body</label>
                <textarea data-role="body" rows="6" class="w-full bg-white border border-slate-300 rounded-sm px-2 py-1.5 text-xs font-mono text-brand-primary">${JSON.stringify(ep.body, null, 2)}</textarea>
              </div>` : ''}
              ${ep.auth !== 'Public' ? `<p class="text-[11px] text-slate-400">Uses the Sandbox Bearer Token set above.</p>` : ''}
              <button type="button" data-role="send" class="text-[11px] font-bold uppercase tracking-wider bg-brand-primary text-white px-4 py-2 rounded-sm hover:bg-brand-primary/90 transition-colors">Send Request</button>
            </div>

            <div data-panel="response" class="p-4 hidden">
              <pre data-role="response-output" class="bg-brand-primary text-slate-400 rounded-sm p-4 text-xs leading-relaxed overflow-x-auto" style="min-height:4rem;">Run a request from the Try it tab to see the response here.</pre>
            </div>
          </div>
        </article>`;
  };

  const renderSection = (section) => `
      <section class="mb-14">
        <div class="mb-4 pb-3 border-b-2 border-brand-primary">
          <h2 class="text-lg font-bold text-brand-primary tracking-tight">${section.title}</h2>
          <p class="text-sm text-slate-500 mt-1">${section.note}</p>
        </div>
        ${section.endpoints.map(renderEndpoint).join('')}
      </section>`;

  const htmlResponse = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SieSika API Reference</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
      tailwind.config = {
        theme: {
          extend: {
            colors: {
              brand: {
                primary: '#0F172A',
                accent: '#F59E0B',
                success: '#10B981',
                surface: '#F8FAFC'
              }
            }
          }
        }
      }
    </script>
    <style>
      @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap');
      body { font-family: 'IBM Plex Sans', sans-serif; }
      code, pre { font-family: 'IBM Plex Mono', monospace; }
    </style>
  </head>
  <body class="bg-brand-surface text-brand-primary antialiased min-h-screen flex flex-col">
    <!-- Header -->
    <header class="bg-brand-primary text-white border-b-2 border-brand-accent">
      <div class="max-w-5xl mx-auto px-6 py-4 flex justify-between items-baseline">
        <div class="flex items-baseline gap-3">
          <span class="text-base font-semibold tracking-tight">SieSika</span>
          <span class="text-xs text-white/50 font-mono">by ArakNet Core</span>
        </div>
        <div class="flex items-baseline gap-4 text-xs font-mono text-white/60">
          <span class="capitalize">${process.env.NODE_ENV || 'development'}</span>
          <span>v1.0.0</span>
        </div>
      </div>
    </header>

    <!-- Title Block -->
    <div class="border-b border-slate-200 bg-white">
      <div class="max-w-5xl mx-auto px-6 py-10">
        <h1 class="text-3xl font-bold tracking-tight text-brand-primary">API Reference</h1>
        <p class="mt-2 text-sm text-slate-500 max-w-2xl">Sprint 01 — Foundation, Authentication &amp; Password Recovery. Endpoints listed below are the only ones currently implemented; see <code class="text-xs bg-slate-100 px-1.5 py-0.5 rounded-sm">sprints/</code> for planned scope.</p>
        <div class="mt-5 flex flex-wrap gap-x-8 gap-y-2 text-xs font-mono text-slate-500 border-t border-slate-100 pt-4">
          <span><span class="text-slate-400">Base URL</span> &nbsp; /api/v1</span>
          <span><span class="text-slate-400">Database</span> &nbsp; Neon PostgreSQL</span>
          <span><span class="text-slate-400">Auth</span> &nbsp; JWT Bearer + bcrypt</span>
          <span><span class="text-slate-400">SMS Gateway</span> &nbsp; Arkesel v2 (sandbox by default)</span>
        </div>

        <div class="mt-6 border border-slate-200 rounded-sm bg-slate-50 p-4 flex flex-wrap items-end gap-3">
          <div class="flex-1 min-w-[240px]">
            <label for="sandbox-token" class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Sandbox Bearer Token</label>
            <input id="sandbox-token" type="text" placeholder="Paste a token, or run /auth/login below to capture one automatically" class="w-full bg-white border border-slate-300 rounded-sm px-3 py-2 text-xs font-mono text-brand-primary" />
          </div>
          <button id="sandbox-clear-token" type="button" class="text-[11px] font-bold uppercase tracking-wider text-slate-500 border border-slate-300 px-4 py-2 rounded-sm hover:bg-slate-100 transition-colors">Clear</button>
        </div>
        <p class="mt-2 text-[11px] text-slate-400">Requests sent from the Try it tabs below hit this server for real — registrations and approvals are not simulated.</p>
      </div>
    </div>

    <!-- Endpoint Reference -->
    <main class="max-w-5xl mx-auto px-6 py-10 flex-1 w-full">
      ${sections.map(renderSection).join('')}
    </main>

    <!-- Footer -->
    <footer class="border-t border-slate-200 bg-white">
      <div class="max-w-5xl mx-auto px-6 py-5 text-xs text-slate-400">
        SieSika by ArakNet Core &copy; ${new Date().getFullYear()}
      </div>
    </footer>

    <script>
      (function () {
        var TOKEN_KEY = 'siesika_sandbox_token';
        var tokenInput = document.getElementById('sandbox-token');
        var clearBtn = document.getElementById('sandbox-clear-token');

        function saveToken(value) {
          try { localStorage.setItem(TOKEN_KEY, value || ''); } catch (e) {}
        }

        if (tokenInput) {
          try {
            var saved = localStorage.getItem(TOKEN_KEY);
            if (saved) tokenInput.value = saved;
          } catch (e) {}

          tokenInput.addEventListener('input', function () {
            saveToken(tokenInput.value.trim());
          });
        }

        if (clearBtn && tokenInput) {
          clearBtn.addEventListener('click', function () {
            tokenInput.value = '';
            saveToken('');
          });
        }

        var activeTabClasses = ['text-brand-primary', 'border-brand-primary'];
        var inactiveTabClasses = ['text-slate-400', 'border-transparent'];

        document.querySelectorAll('[data-endpoint]').forEach(function (panel) {
          var tabs = panel.querySelectorAll('[data-tab]');
          var views = panel.querySelectorAll('[data-panel]');

          function activateTab(name) {
            tabs.forEach(function (t) {
              var isMatch = t.getAttribute('data-tab') === name;
              t.classList.remove.apply(t.classList, isMatch ? inactiveTabClasses : activeTabClasses);
              t.classList.add.apply(t.classList, isMatch ? activeTabClasses : inactiveTabClasses);
            });
            views.forEach(function (v) {
              v.classList.toggle('hidden', v.getAttribute('data-panel') !== name);
            });
          }

          tabs.forEach(function (tab) {
            tab.addEventListener('click', function () {
              activateTab(tab.getAttribute('data-tab'));
            });
          });

          var sendBtn = panel.querySelector('[data-role="send"]');
          if (!sendBtn) return;

          sendBtn.addEventListener('click', function () {
            var method = panel.getAttribute('data-method');
            var authLevel = panel.getAttribute('data-auth');
            var pathInput = panel.querySelector('[data-role="path"]');
            var bodyInput = panel.querySelector('[data-role="body"]');
            var responseOutput = panel.querySelector('[data-role="response-output"]');
            var path = pathInput ? pathInput.value.trim() : panel.getAttribute('data-path');

            var options = { method: method, headers: {} };

            if (bodyInput) {
              var raw = bodyInput.value.trim();
              if (raw) {
                try {
                  JSON.parse(raw);
                } catch (parseError) {
                  responseOutput.textContent = 'Invalid JSON in request body: ' + parseError.message;
                  responseOutput.classList.remove('text-slate-400', 'text-emerald-300');
                  responseOutput.classList.add('text-red-300');
                  activateTab('response');
                  return;
                }
                options.body = raw;
                options.headers['Content-Type'] = 'application/json';
              }
            }

            if (authLevel !== 'Public' && tokenInput && tokenInput.value.trim()) {
              options.headers['Authorization'] = 'Bearer ' + tokenInput.value.trim();
            }

            sendBtn.disabled = true;
            var originalLabel = sendBtn.textContent;
            sendBtn.textContent = 'Sending...';

            fetch('/api/v1' + path, options)
              .then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (json) {
                  return { status: res.status, ok: res.ok, json: json };
                });
              })
              .then(function (result) {
                responseOutput.textContent = 'HTTP ' + result.status + '\\n\\n' + JSON.stringify(result.json, null, 2);
                responseOutput.classList.remove('text-slate-400', 'text-red-300', 'text-emerald-300');
                responseOutput.classList.add(result.ok ? 'text-emerald-300' : 'text-red-300');

                if (result.json && result.json.data && result.json.data.token && tokenInput) {
                  tokenInput.value = result.json.data.token;
                  saveToken(result.json.data.token);
                }
              })
              .catch(function (err) {
                responseOutput.textContent = 'Request failed: ' + err.message;
                responseOutput.classList.remove('text-slate-400', 'text-emerald-300');
                responseOutput.classList.add('text-red-300');
              })
              .finally(function () {
                sendBtn.disabled = false;
                sendBtn.textContent = originalLabel;
                activateTab('response');
              });
          });
        });
      })();
    </script>
  </body>
  </html>
  `;

  res.setHeader('Content-Type', 'text/html');
  res.status(200).send(htmlResponse);
});

// Mount Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/admin', adminRoutes);

module.exports = app;
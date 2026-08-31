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

  const htmlResponse = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SieSika Core API Engine</title>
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
      @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');
      body { font-family: 'Plus Jakarta Sans', sans-serif; }
      code, pre { font-family: 'JetBrains Mono', monospace; }
    </style>
  </head>
  <body class="bg-brand-surface text-brand-primary antialiased min-h-screen flex flex-col">
    <!-- Header -->
    <header class="bg-brand-primary text-white border-b border-brand-primary/90 shadow-sm">
      <div class="max-w-7xl mx-auto px-6 py-5 flex justify-between items-center">
        <div class="flex items-center space-x-4">
          <!-- Logo Icon: Digital Safe Box -->
          <div class="w-10 h-10 bg-brand-primary border border-brand-accent/30 rounded-lg flex items-center justify-center shadow-inner">
            <svg class="w-5 h-5 text-brand-accent" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <rect x="3" y="4" width="18" height="16" rx="2" stroke-width="2"/>
              <path stroke-width="2" d="M12 10v4m0 0a2 2 0 100-4 2 2 0 000 4z"/>
            </svg>
          </div>
          <div>
            <span class="text-xl font-bold tracking-tight">SieSika API</span>
            <span class="text-xs block text-brand-surface/70 font-medium tracking-wide">by ArakNet Core</span>
          </div>
        </div>
        <div class="flex items-center space-x-4">
          <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">
            <span class="w-2 h-2 rounded-full bg-brand-success mr-2 animate-pulse"></span>
            Operational
          </span>
          <span class="text-xs text-brand-surface/50 font-mono hidden sm:inline border-l border-brand-surface/20 pl-4">v1.0.0</span>
        </div>
      </div>
    </header>

    <!-- Main Content Container -->
    <main class="max-w-7xl mx-auto px-6 py-10 flex-1 w-full space-y-8">
      <!-- Status Cards Grid -->
      <section class="grid grid-cols-1 md:grid-cols-4 gap-5">
        <div class="bg-white p-6 rounded-xl border border-slate-200 hover:border-brand-accent/50 transition-colors shadow-sm">
          <div class="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Environment</div>
          <div class="text-lg font-bold capitalize text-brand-primary">${process.env.NODE_ENV || 'Development'}</div>
          <div class="text-xs text-slate-500 mt-2 font-medium">Vercel Serverless Runtime</div>
        </div>

        <div class="bg-white p-6 rounded-xl border border-slate-200 hover:border-brand-accent/50 transition-colors shadow-sm">
          <div class="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Database Ledger</div>
          <div class="text-lg font-bold text-brand-primary">Neon PostgreSQL</div>
          <div class="text-xs text-slate-500 mt-2 font-medium">Stateless Pool Active</div>
        </div>

        <div class="bg-white p-6 rounded-xl border border-slate-200 hover:border-brand-accent/50 transition-colors shadow-sm">
          <div class="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Payment Rail</div>
          <div class="text-lg font-bold text-brand-primary">Paystack MoMo</div>
          <div class="text-xs text-slate-500 mt-2 font-medium">Escrow Settlement Linked</div>
        </div>

        <div class="bg-white p-6 rounded-xl border border-slate-200 hover:border-brand-accent/50 transition-colors shadow-sm">
          <div class="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Automated Tasks</div>
          <div class="text-lg font-bold text-brand-primary">00:00 GMT</div>
          <div class="text-xs text-slate-500 mt-2 font-medium">Vercel Cron Processor</div>
        </div>
      </section>

      <!-- API Specifications Table -->
      <section class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="px-6 py-5 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
          <div>
            <h2 class="text-sm font-bold text-brand-primary uppercase tracking-wide">Core Endpoint Registry</h2>
            <p class="text-xs text-slate-500 mt-1">RESTful services exposed under the /api/v1 namespace</p>
          </div>
          <span class="text-xs font-mono text-slate-500 bg-slate-200/50 px-3 py-1.5 rounded-md font-semibold">Base: /api/v1</span>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse text-sm">
            <thead>
              <tr class="border-b border-slate-200 bg-white text-brand-primary font-bold text-xs uppercase tracking-wider">
                <th class="py-4 px-6">Method</th>
                <th class="py-4 px-6">Route Path</th>
                <th class="py-4 px-6">Access Level</th>
                <th class="py-4 px-6">Description</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 font-mono text-xs">
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">POST</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/auth/register</td>
                <td class="py-4 px-6"><span class="font-sans text-slate-500 font-medium">Public</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Register new user and initialize ledger entry</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">POST</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/auth/login</td>
                <td class="py-4 px-6"><span class="font-sans text-slate-500 font-medium">Public</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Validate credentials and return JWT bearer token</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">POST</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/auth/forgot-password</td>
                <td class="py-4 px-6"><span class="font-sans text-slate-500 font-medium">Public</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Send a password reset OTP via SMS</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">POST</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/auth/reset-password</td>
                <td class="py-4 px-6"><span class="font-sans text-slate-500 font-medium">Public</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Validate OTP and set a new password</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-brand-success/10 text-brand-success border border-brand-success/20">POST</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/auth/logout</td>
                <td class="py-4 px-6"><span class="font-sans text-brand-primary font-semibold">Bearer Token</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Acknowledge logout (client discards the token)</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-blue-100 text-blue-700 border border-blue-200">GET</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/users/me</td>
                <td class="py-4 px-6"><span class="font-sans text-brand-primary font-semibold">Bearer Token</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Fetch authenticated profile and active vault associations</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-amber-100 text-amber-700 border border-amber-200">PUT</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/users/me</td>
                <td class="py-4 px-6"><span class="font-sans text-brand-primary font-semibold">Bearer Token</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Update authenticated user's profile fields</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-blue-100 text-blue-700 border border-blue-200">GET</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/admin/users/pending</td>
                <td class="py-4 px-6"><span class="font-sans text-brand-accent font-bold bg-brand-accent/10 px-2.5 py-1 rounded border border-brand-accent/20">Super Admin</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">List users awaiting approval before they can transact</td>
              </tr>
              <tr class="hover:bg-brand-surface/60 transition-colors">
                <td class="py-4 px-6"><span class="px-2.5 py-1 rounded text-[10px] font-bold bg-amber-100 text-amber-700 border border-amber-200">PATCH</span></td>
                <td class="py-4 px-6 font-semibold text-brand-primary">/admin/users/:id/approve</td>
                <td class="py-4 px-6"><span class="font-sans text-brand-accent font-bold bg-brand-accent/10 px-2.5 py-1 rounded border border-brand-accent/20">Super Admin</span></td>
                <td class="py-4 px-6 font-sans text-slate-600">Approve a registered user to unlock transacting</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </main>

    <!-- Footer -->
    <footer class="bg-white border-t border-slate-200 py-6 mt-auto">
      <div class="max-w-7xl mx-auto px-6 flex flex-col sm:flex-row justify-between items-center text-xs text-slate-400 font-medium">
        <div>SieSika by ArakNet Core &copy; ${new Date().getFullYear()}. All rights reserved.</div>
        <div class="mt-2 sm:mt-0 font-mono text-[10px] bg-slate-100 px-3 py-1.5 rounded text-slate-500 tracking-wider">SYSTEM STATUS: HTTP 200 OK</div>
      </div>
    </footer>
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
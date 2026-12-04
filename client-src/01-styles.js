    const CSS = `
.dsho-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s;white-space:nowrap}
.dsho-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary)}
.dsho-chip.active-plan{border-color:color-mix(in srgb,var(--color-blue-500,#3b82f6) 55%,transparent);background:color-mix(in srgb,var(--color-blue-500,#3b82f6) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-exec{border-color:color-mix(in srgb,var(--color-emerald-500,#10b981) 55%,transparent);background:color-mix(in srgb,var(--color-emerald-500,#10b981) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-rev{border-color:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 55%,transparent);background:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-chip.active-direct{border-color:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 55%,transparent);background:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 11%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.dsho-dot.plan{background:var(--color-blue-500,#3b82f6)}
.dsho-dot.exec{background:var(--color-emerald-500,#10b981);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-emerald-500,#10b981) 20%,transparent)}
.dsho-dot.rev{background:var(--color-violet-500,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-violet-500,#8b5cf6) 20%,transparent)}
.dsho-dot.direct{background:var(--color-cyan-500,#06b6d4);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-cyan-500,#06b6d4) 20%,transparent)}
.dsho-chip.active-plan .dsho-dot{background:var(--color-blue-500,#3b82f6)}
.dsho-chip.active-exec .dsho-dot{background:var(--color-emerald-500,#10b981)}
.dsho-chip.active-rev .dsho-dot{background:var(--color-violet-500,#8b5cf6)}
.dsho-chip.active-direct .dsho-dot{background:var(--color-cyan-500,#06b6d4)}
.dsho-popover{position:fixed;z-index:2200;width:380px;max-width:calc(100vw - 24px);background:var(--dsw-alias-bg-overlay,#1e1e22);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:12px;box-shadow:var(--dsw-shadow-lv3,0 16px 40px rgba(0,0,0,.35));padding:14px;color:var(--dsw-alias-label-primary);font-size:12.5px}
.dsho-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.dsho-pop-title{font-weight:650;font-size:13px;display:flex;align-items:center;gap:6px}
.dsho-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--color-neutral-500,#71717a) 15%,transparent);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsho-badge.plan{background:color-mix(in srgb,var(--color-blue-500,#3b82f6) 15%,transparent);color:var(--color-blue-500,#3b82f6)}
.dsho-badge.exec{background:color-mix(in srgb,var(--color-emerald-500,#10b981) 15%,transparent);color:var(--color-emerald-500,#10b981)}
.dsho-badge.rev{background:color-mix(in srgb,var(--color-violet-500,#8b5cf6) 15%,transparent);color:var(--color-violet-500,#8b5cf6)}
.dsho-badge.direct{background:color-mix(in srgb,var(--color-cyan-500,#06b6d4) 15%,transparent);color:var(--color-cyan-500,#06b6d4)}
.dsho-badge.warn{background:color-mix(in srgb,var(--color-amber-500,#f59e0b) 15%,transparent);color:var(--color-amber-500,#f59e0b)}
.dsho-badge.bad{background:color-mix(in srgb,var(--color-red-500,#ef4444) 15%,transparent);color:var(--color-red-500,#ef4444)}
.dsho-role-row td{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));font-weight:600}
.dsho-model-indent{padding-left:18px !important}
.dsho-effort-tag{display:inline-block;margin-left:5px;padding:1px 5px;border-radius:4px;font-size:10px;background:rgba(128,128,128,.16);color:var(--dsw-alias-label-secondary)}
.dsho-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.dsho-field label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsho-meta-line{font-size:11px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.dsho-row{display:flex;align-items:center;gap:6px}
.dsho-select,.dsho-input{width:100%;box-sizing:border-box;height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:var(--dsw-alias-bg-base,rgba(0,0,0,.15));color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;transition:border-color .15s}
.dsho-select:focus,.dsho-input:focus{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 45%,transparent);outline-offset:-1px}
.dsho-select.effort{width:118px;flex:none}
.dsho-effort-fixed{height:30px;padding:0 9px;border-radius:7px;border:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.24));display:inline-flex;align-items:center;font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;flex:none}
.dsho-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .15s,border-color .15s}
.dsho-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.dsho-btn.primary{background:var(--dsw-alias-brand-primary,#3b82f6);border-color:transparent;color:#fff}
.dsho-btn.primary:hover:not(:disabled){filter:brightness(1.06)}
.dsho-btn.sm{height:24px;padding:0 8px;font-size:11.5px}
.dsho-btn:disabled{opacity:.5;cursor:not-allowed}
.dsho-switch{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;font-size:12.5px;cursor:pointer}
.dsho-switch input{cursor:pointer}
.dsho-divider{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.16));margin:10px 0}
.dsho-page{height:100%;overflow:auto;padding:20px 24px 48px;color:var(--dsw-alias-label-primary);container-type:inline-size;container-name:dsho-page}
.dsho-wrap{max-width:1100px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.dsho-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsho-h1{margin:0;font-size:18px;font-weight:700;display:flex;align-items:center;gap:8px;letter-spacing:-0.015em}
.dsho-sub{margin:3px 0 0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsho-tabs{display:flex;gap:4px;flex-wrap:wrap;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.07));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dsho-tab{height:28px;padding:0 12px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12.5px;font-weight:600;cursor:pointer;transition:background .15s,color .15s}
.dsho-tab:hover{color:var(--dsw-alias-label-primary)}
.dsho-tab.active{background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
.dsho-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.dsho-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;overflow:hidden}
.dsho-strip-item{padding:11px 14px;display:flex;flex-direction:column;gap:3px;border-right:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));text-align:left;background:transparent;border-top:none;border-bottom:none;border-left:none;color:inherit}
.dsho-strip-item:last-child{border-right:none}
.dsho-strip-item.clickable{cursor:pointer}
.dsho-strip-item.clickable:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}
.dsho-strip-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsho-strip-val{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.2}
.dsho-strip-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsho-card{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:14px 16px}
.dsho-card h3{margin:0 0 10px;font-size:13.5px;font-weight:650;display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsho-mono{font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11.5px;font-variant-numeric:tabular-nums}
.dsho-empty{border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:12px;padding:28px 20px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary)}
.dsho-empty-title{font-size:13.5px;font-weight:650;color:var(--dsw-alias-label-primary)}
.dsho-empty-body{font-size:12px;max-width:460px;line-height:1.5}
.dsho-split{display:grid;grid-template-columns:300px minmax(0,1fr);gap:14px;align-items:start}
.dsho-rail{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:10px;display:flex;flex-direction:column;gap:8px;max-height:680px;overflow:auto}
.dsho-sess-item{width:100%;text-align:left;padding:9px 10px;border-radius:9px;border:1px solid transparent;background:transparent;color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:background .15s,border-color .15s}
.dsho-sess-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}
.dsho-sess-item.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 42%,transparent)}
.dsho-pill-group{display:flex;gap:4px;flex-wrap:wrap}
.dsho-pill{height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:500;cursor:pointer}
.dsho-pill.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 45%,transparent);color:var(--dsw-alias-label-primary)}
.dsho-tl{position:relative;padding-left:22px;display:flex;flex-direction:column;gap:12px;margin-top:4px}
.dsho-tl::before{content:"";position:absolute;left:8px;top:6px;bottom:6px;width:1.5px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.22))}
.dsho-tl-item{position:relative;display:flex;flex-direction:column;gap:3px}
.dsho-tl-node{position:absolute;left:-22px;top:2px;width:17px;height:17px;border-radius:50%;background:var(--dsw-alias-bg-overlay,#1e1e22);border:1.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));display:flex;align-items:center;justify-content:center}
.dsho-tl-node.handoff{border-color:var(--color-emerald-500,#10b981);color:var(--color-emerald-500,#10b981)}
.dsho-tl-node.handback,.dsho-tl-node.user_interrupt{border-color:var(--color-amber-500,#f59e0b);color:var(--color-amber-500,#f59e0b)}
.dsho-tl-node.review{border-color:var(--color-blue-500,#3b82f6);color:var(--color-blue-500,#3b82f6)}
.dsho-plan-pre{margin:6px 0 0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.16));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11.5px;white-space:pre-wrap;max-height:240px;overflow:auto;line-height:1.45}
.dsho-err{padding:8px 12px;border-radius:8px;background:color-mix(in srgb,var(--color-red-500,#ef4444) 14%,transparent);color:var(--color-red-500,#ef4444);font-size:12px}
.dsho-flash{padding:7px 12px;border-radius:8px;background:color-mix(in srgb,var(--color-emerald-500,#10b981) 14%,transparent);color:var(--color-emerald-500,#10b981);font-size:12px}
.dsho-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-bottom:8px}
.dsho-leg-item{display:inline-flex;align-items:center;gap:5px}
.dsho-leg-sw{width:10px;height:10px;border-radius:2px;flex:none}
.dsho-table-wrap{overflow-x:auto}
.dsho-table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.dsho-table th,.dsho-table td{padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.15));text-align:left;vertical-align:middle}
.dsho-table th{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsho-table td.num,.dsho-table th.num{text-align:right;white-space:nowrap}
.dsho-price-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
@container dsho-page (max-width:780px){.dsho-grid,.dsho-split{grid-template-columns:1fr}.dsho-strip{grid-template-columns:repeat(2,minmax(0,1fr))}.dsho-strip-item{border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14))}.dsho-price-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container dsho-page (max-width:480px){.dsho-strip{grid-template-columns:1fr}}
.dsho-sidepane{height:100%;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:12.5px}
.dsho-sidepane .dsho-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
.dsho-sidepane .dsho-strip-item{border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14))}
.dsho-sidepane .dsho-card{padding:11px 12px}
.dsho-hdr-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .15s,color .15s}
.dsho-hdr-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary)}
.dsho-hdr-btn .dsho-hdr-dot{position:absolute;right:3px;bottom:3px;width:6px;height:6px;border-radius:50%;border:1.5px solid var(--dsw-alias-bg-base,#18181b)}
.dsho-onboarding{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 8%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 30%,transparent);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dsho-presets,.dsho-mode-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.dsho-preset-card,.dsho-mode-card{text-align:left;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:border-color .15s,background .15s}
.dsho-preset-card:hover,.dsho-mode-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 6%,transparent)}
.dsho-preset-card.active,.dsho-mode-card.active{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 65%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#3b82f6) 11%,transparent)}
.dsho-drawer{background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:12px;padding:10px 14px}
.dsho-drawer>summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);list-style:none;display:flex;align-items:center;justify-content:space-between}
.dsho-drawer-body{margin-top:10px;display:flex;flex-direction:column;gap:8px}
.dsho-cap-strip{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsho-cap-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-base,rgba(0,0,0,.08))}
.dsho-worker-item{padding:8px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-base,rgba(0,0,0,.08));display:flex;flex-direction:column;gap:4px}
.dsho-warn-banner{padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--color-amber-500,#f59e0b) 45%,transparent);background:color-mix(in srgb,var(--color-amber-500,#f59e0b) 12%,transparent);color:var(--color-amber-500,#f59e0b);font-size:11.5px;line-height:1.4}
@container dsho-page (max-width:780px){.dsho-presets,.dsho-mode-cards{grid-template-columns:1fr}}
`


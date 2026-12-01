// Helpers shared by the quiz page and the admin page.
(function () {
  const cfg = window.QUIZ_CONFIG;

  // Apps Script accepts a plain-text POST without a CORS preflight.
  async function api(body, timeoutMs = 20000) {
    if (!cfg.API_URL || cfg.API_URL.startsWith("PASTE_")) {
      const e = new Error("not_configured"); e.code = "not_configured"; throw e;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(cfg.API_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const data = await res.json();
      if (!data.ok) { const e = new Error(data.error || "error"); e.code = data.error || "error"; throw e; }
      return data;
    } catch (err) {
      if (!err.code) err.code = "network";
      throw err;
    } finally { clearTimeout(t); }
  }

  const $ = id => document.getElementById(id);
  // Step names: the host's edits (from the admin page) win, then PHASE_LABELS in config.js,
  // then the internal phase id. The id never changes, so renaming never affects answers or scores.
  let custom = {};
  const defaultLabel = p => (cfg.PHASE_LABELS && cfg.PHASE_LABELS[p]) || p;
  const label = p => custom[p] || defaultLabel(p);
  // Returns true if the names changed.
  function setLabels(obj) {
    const next = obj && typeof obj === "object" ? obj : {};
    if (JSON.stringify(next) === JSON.stringify(custom)) return false;
    custom = next; return true;
  }

  function setMsg(el, text, err) {
    el.hidden = !text; el.textContent = text || ""; el.classList.toggle("err", !!err);
  }

  function summaryList(el, steps) {
    el.innerHTML = "";
    steps.forEach((s, i) => {
      const li = document.createElement("li");
      li.innerHTML = `<span class="n">${i + 1}</span><span></span><span class="d"></span>`;
      li.children[1].textContent = label(s.phase);
      li.children[2].textContent = `${s.days} ${s.days === 1 ? "day" : "days"}`;
      el.appendChild(li);
    });
  }


  // Drag-to-reorder for a list of .step rows with a .grip handle and a .num label.
  // Calls onChange() after every move (drop or arrow key).
  function makeSortable(ol, onChange) {
    /* Pointer drag: mouse, touch and pen.
       The held step is lifted out of the list (position:fixed) and follows the pointer exactly;
       a placeholder holds its slot, and the other steps slide out of the way. */
    let drag=null;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function startDrag(e,li,grip){
      if(drag || (e.button!==undefined && e.button!==0)) return;
      e.preventDefault();
      try{ grip.setPointerCapture(e.pointerId); }catch(err){}
      const r=li.getBoundingClientRect();
      const ph=document.createElement("li");
      ph.className="step-placeholder"; ph.style.height=r.height+"px";
      ol.insertBefore(ph,li);
      Object.assign(li.style,{position:"fixed",left:r.left+"px",top:r.top+"px",width:r.width+"px",margin:"0"});
      li.classList.add("dragging");
      document.body.classList.add("is-dragging");
      drag={li,grip,ph,ol,id:e.pointerId,offsetY:e.clientY-r.top,top:r.top,pointerY:e.clientY,raf:0,lastIndex:-1};
      grip.addEventListener("pointermove",onDrag);
      grip.addEventListener("pointerup",endDrag);
      grip.addEventListener("pointercancel",endDrag);
      grip.addEventListener("lostpointercapture",endDrag);
      drag.raf=requestAnimationFrame(tick);
    }

    function onDrag(e){
      if(!drag || e.pointerId!==drag.id) return;
      e.preventDefault();
      drag.pointerY=e.clientY;
    }

    // Runs every frame while dragging: position the card, auto-scroll, reorder.
    function tick(){
      if(!drag) return;
      update(true);
      drag.raf=requestAnimationFrame(tick);
    }
    function update(scroll){
      const {li,ph,ol}=drag;
      // Keep the card inside the list area
      const listR=ol.getBoundingClientRect(), h=li.offsetHeight;
      let top=drag.pointerY-drag.offsetY;
      top=Math.max(listR.top-h/2, Math.min(listR.bottom-h/2, top));
      drag.top=top;
      li.style.top=top+"px";

      // Auto-scroll when the pointer is near the top, or near the sticky footer
      const foot=document.querySelector(".foot");
      const bottomEdge=foot ? foot.getBoundingClientRect().top : window.innerHeight;
      const zone=80, y=drag.pointerY;
      let speed=0;
      if(y<zone) speed=-Math.ceil((zone-y)/zone*14);
      else if(y>bottomEdge-zone) speed=Math.ceil((y-(bottomEdge-zone))/zone*14);
      if(speed && scroll) window.scrollBy(0,speed);

      // Find the slot under the card's centre
      const others=[...ol.children].filter(n=>n!==li && n!==ph);
      // Use layout positions (offsetTop), not animated ones, so sliding steps don't cause flicker
      // Swap at half overlap: moving up, the card's top edge passes a step's midpoint;
      // moving down, its bottom edge does.
      const base=ph.getBoundingClientRect().top-ph.offsetTop;
      const midOf=n=>base+n.offsetTop+n.offsetHeight/2;
      let target;
      if(top < base+ph.offsetTop){
        target=others.find(n=>top < midOf(n)) || null;
      } else {
        const bottom=top+h;
        let last=-1; others.forEach((n,i)=>{ if(bottom > midOf(n)) last=i; });
        target=others[last+1] || null;
      }
      let next=ph.nextElementSibling; if(next===li) next=li.nextElementSibling;
      if(next!==target) moveWithAnimation(()=>ol.insertBefore(ph,target), others);
    }

    // FLIP: measure, move, then animate each sibling from its old spot to the new one.
    function moveWithAnimation(mutate, nodes){
      const before=new Map(nodes.map(n=>[n,n.getBoundingClientRect().top]));
      mutate();
      if(reduceMotion) { renumberLive(); return; }
      nodes.forEach(n=>{
        const dy=before.get(n)-n.getBoundingClientRect().top;
        if(!dy) return;
        n.style.transition="none";
        n.style.transform=`translateY(${dy}px)`;
        n.getBoundingClientRect();
        n.style.transition="transform .18s cubic-bezier(.2,.7,.3,1)";
        n.style.transform="";
      });
      renumberLive();
      if(navigator.vibrate) { try{ navigator.vibrate(4); }catch(e){} }
    }

    // Show the numbers the steps would have if dropped now.
    function renumberLive(){
      if(!drag) return;
      let i=0;
      [...drag.ol.children].forEach(n=>{
        if(n===drag.li) return;
        const target = n===drag.ph ? drag.li : n;
        target.querySelector(".num").textContent=++i;
      });
    }

    function endDrag(e){
      if(!drag || (e && e.pointerId!==undefined && e.pointerId!==drag.id)) return;
      const {li,grip,ph,ol}=drag;
      cancelAnimationFrame(drag.raf);
      if(e && e.type==="pointerup" && e.clientY!==undefined){ drag.pointerY=e.clientY; }
      update(false); // settle on the slot under the final pointer position
      grip.removeEventListener("pointermove",onDrag);
      grip.removeEventListener("pointerup",endDrag);
      grip.removeEventListener("pointercancel",endDrag);
      grip.removeEventListener("lostpointercapture",endDrag);
      try{ grip.releasePointerCapture(drag.id); }catch(err){}
      drag=null;

      const finish=()=>{
        ol.insertBefore(li,ph); ph.remove();
        li.classList.remove("dragging","dropping");
        Object.assign(li.style,{position:"",left:"",top:"",width:"",margin:"",transition:"",transform:""});
        [...ol.children].forEach(n=>{ n.style.transition=""; n.style.transform=""; });
        document.body.classList.remove("is-dragging");
        onChange();
      };
      if(reduceMotion){ finish(); return; }
      // Glide the card into its slot, then drop it in
      const target=ph.getBoundingClientRect().top;
      li.classList.add("dropping");
      li.style.transition="top .16s cubic-bezier(.2,.7,.3,1)";
      li.style.top=target+"px";
      let done=false;
      const once=()=>{ if(done) return; done=true; finish(); };
      li.addEventListener("transitionend",once,{once:true});
      setTimeout(once,220);
    }

    ol.addEventListener("pointerdown", e => {
      const grip = e.target.closest(".grip");
      if (grip && ol.contains(grip)) startDrag(e, grip.closest("li"), grip);
    });
    ol.addEventListener("keydown", e => {
      const grip = e.target.closest(".grip"); if (!grip || !ol.contains(grip)) return;
      const li = grip.closest("li");
      if (e.key === "ArrowUp" && li.previousElementSibling) { e.preventDefault(); ol.insertBefore(li, li.previousElementSibling); onChange(); grip.focus(); }
      if (e.key === "ArrowDown" && li.nextElementSibling) { e.preventDefault(); ol.insertBefore(li.nextElementSibling, li); onChange(); grip.focus(); }
    });
  }

  const GRIP = '<svg viewBox="0 0 14 20" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="2"/><circle cx="11" cy="3" r="2"/><circle cx="3" cy="10" r="2"/><circle cx="11" cy="10" r="2"/><circle cx="3" cy="17" r="2"/><circle cx="11" cy="17" r="2"/></svg>';

  /* ---------- Scoring (same on the admin page and the participant results page) ---------- */
  // The correct positions (0-based) for a phase: its own slot, or every slot held by its
  // "any order" group. A group can be neighbouring steps (a block) or steps further apart
  // that are interchangeable, such as two steps that usually run in parallel.
  function block(p, k) {
    const ci = k.order.indexOf(p); if (ci < 0) return null;
    const g = (k.groups || []).find(g => g.includes(p));
    const pos = g ? g.map(q => k.order.indexOf(q)).filter(i => i >= 0).sort((a, b) => a - b) : [ci];
    return { lo: pos[0], hi: pos[pos.length - 1], pos };
  }
  // "6", "6–8" for a block, "6/8" for interchangeable steps that aren't neighbours.
  const slots = b => b.pos.length === 1 ? `${b.lo + 1}`
    : b.hi - b.lo === b.pos.length - 1 ? `${b.lo + 1}–${b.hi + 1}` : b.pos.map(i => i + 1).join("/");
  const posLabel = b => `#${slots(b)}`;

  function stepResult(st, gi, k) {
    const b = block(st.phase, k); if (!b) return null;
    // Distance to the nearest correct slot (0 when it's in one of them).
    const dist = Math.min(...b.pos.map(q => Math.abs(gi - q)));
    const c = k.days[st.phase], timed = Number.isInteger(c);
    const daysCredit = !timed ? null : c === 0 ? (st.days === 0 ? 1 : 0) : Math.max(0, 1 - Math.abs(st.days - c) / c);
    return { b, dist, orderCredit: Math.max(0, 1 - dist / 3), c, timed, daysCredit, daysOk: !timed || st.days === c };
  }

  function scoreSub(s, k) {
    const steps = s.steps || [], n = k.order.length;
    // Steps with days left blank (TBD) count for order only.
    const timed = k.order.filter(p => Number.isInteger(k.days[p])).length;
    let o = 0, d = 0;
    steps.forEach((st, gi) => {
      const r = stepResult(st, gi, k); if (!r) return;
      o += r.orderCredit;
      if (r.timed) d += r.daysCredit;
    });
    const orderPct = o / n * 100, daysPct = timed ? d / timed * 100 : 0;
    const w = timed ? (k.orderWeight ?? 50) / 100 : 1;
    return { orderPct, daysPct, total: w * orderPct + (1 - w) * daysPct };
  }

  // Group submissions by team, then by person (one browser = one person; their latest
  // answer counts). With a key, each team's score is the average of its members.
  function teamRows(subs, k) {
    const byTeam = {};
    subs.forEach(s => {
      const t = (byTeam[s.team] = byTeam[s.team] || {});
      const id = s.clientId || ("anon-" + s.submittedAt);
      (t[id] = t[id] || []).push(s);
    });
    const known = cfg.TEAMS || [];
    const teams = known.filter(t => byTeam[t]).concat(Object.keys(byTeam).filter(t => !known.includes(t)));
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    const rows = teams.map(t => {
      const members = Object.values(byTeam[t]).map(list => {
        list.sort((a, b) => b.submittedAt - a.submittedAt);
        return { s: list[0], first: list[list.length - 1].submittedAt, count: list.length };
      }).sort((a, b) => a.first - b.first);
      members.forEach((m, i) => { m.name = `${t} #${i + 1}`; m.sc = k ? scoreSub(m.s, k) : null; });
      const team = { t, members, last: Math.max(...members.map(m => m.s.submittedAt)) };
      if (k) {
        team.total = avg(members.map(m => m.sc.total));
        team.orderPct = avg(members.map(m => m.sc.orderPct));
        team.daysPct = avg(members.map(m => m.sc.daysPct));
      }
      return team;
    });
    if (k) rows.sort((a, b) => b.total - a.total || a.last - b.last);
    return rows;
  }

  window.Quiz = { cfg, api, $, setMsg, summaryList, label, defaultLabel, setLabels, makeSortable, GRIP, block, slots, posLabel, stepResult, scoreSub, teamRows };
})();

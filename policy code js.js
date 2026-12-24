(function(){
 var B=window.BC||{};
 var EDIT=/[?&]edit=1/.test(location.search);   // add ?edit=1 to a page address to see unfilled items highlighted
 function ph(el,t){el.textContent='['+t+']';if(EDIT)el.className='ph'}
 function ok(v){return v!=null&&String(v).trim()!==''&&!/^YOUR/i.test(String(v).trim())}
 function fill(){
  document.querySelectorAll('[data-c]').forEach(function(el){var k=el.getAttribute('data-c'),v=B[k];ok(v)?el.textContent=v:ph(el,v||k)});
  document.querySelectorAll('[data-mail]').forEach(function(el){var k=el.getAttribute('data-mail'),v=B[k];if(ok(v)){el.textContent=v;el.href='mailto:'+v}else ph(el,v||k)});
  var hf=document.getElementById('hof');
  if(hf){var l=B.hallOfFame||[];hf.innerHTML=l.length?'<table><tr><th>Researcher</th><th>Date</th><th>Contribution</th></tr>'+l.map(function(r){
   return '<tr><td>'+esc(r.name)+'</td><td>'+esc(r.date)+'</td><td>'+esc(r.note)+'</td></tr>'}).join('')+'</table>':'<p>No entries yet. Be the first to help us improve our security.</p>'}
 }

 function foot(){
  var f=document.getElementById('bcfoot');if(!f)return;var L=[];
  function mail(v){return '<a href="mailto:'+esc(v)+'">'+esc(v)+'</a>'}
  var g=[];if(ok(B.grievanceName))g.push(esc(B.grievanceName));if(ok(B.grievanceDesignation))g.push(esc(B.grievanceDesignation));
  if(ok(B.grievanceEmail))g.push(mail(B.grievanceEmail));if(ok(B.grievancePhone))g.push(esc(B.grievancePhone));
  if(g.length)L.push('<div><b>Grievance Officer</b>: '+g.join(' &middot; ')+' &middot; We acknowledge complaints within 48 hours and aim to resolve them within one month.</div>');
  var s=[];if(ok(B.supportEmail))s.push(mail(B.supportEmail));if(ok(B.supportPhone))s.push(esc(B.supportPhone));
  if(s.length)L.push('<div><b>Customer support</b>: '+s.join(' &middot; ')+(ok(B.supportHours)?' ('+esc(B.supportHours)+')':'')+'</div>');
  var c=[];if(ok(B.company))c.push(esc(B.company));if(ok(B.address))c.push(esc(B.address));if(ok(B.gstin))c.push('GSTIN: '+esc(B.gstin));
  if(c.length)L.push('<div>'+c.join(' &middot; ')+'</div>');
  f.innerHTML=L.join('');f.style.display=L.length?'':'none';
 }
 function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){fill();foot()});else{fill();foot()}foot();
})();

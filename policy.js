(function(){
 var B=window.BC||{};
 function ph(el,t){el.textContent='['+t+']';el.className='ph'}
 function ok(v){return v!=null&&String(v).trim()!==''&&!/^YOUR/i.test(String(v).trim())}
 function fill(){
  document.querySelectorAll('[data-c]').forEach(function(el){var k=el.getAttribute('data-c'),v=B[k];ok(v)?el.textContent=v:ph(el,v||k)});
  document.querySelectorAll('[data-mail]').forEach(function(el){var k=el.getAttribute('data-mail'),v=B[k];if(ok(v)){el.textContent=v;el.href='mailto:'+v}else ph(el,v||k)});
  var hf=document.getElementById('hof');
  if(hf){var l=B.hallOfFame||[];hf.innerHTML=l.length?'<table><tr><th>Researcher</th><th>Date</th><th>Contribution</th></tr>'+l.map(function(r){
   return '<tr><td>'+esc(r.name)+'</td><td>'+esc(r.date)+'</td><td>'+esc(r.note)+'</td></tr>'}).join('')+'</table>':'<p>No entries yet. Be the first to help us improve our security.</p>'}
 }
 function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',fill);else fill();
})();

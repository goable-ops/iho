// Native disclosure works without JS. Enhance keyboard dismissal and same-page focus.
document.querySelectorAll('.site-menu').forEach(menu=>{
  const summary=menu.querySelector('summary');
  menu.querySelectorAll('a').forEach(link=>link.addEventListener('click',()=>{
    const url=new URL(link.href,location.href);
    menu.open=false;
    if(url.origin===location.origin&&url.pathname===location.pathname&&url.hash){
      const target=document.getElementById(decodeURIComponent(url.hash.slice(1)));
      if(target){target.setAttribute('tabindex','-1');target.focus({preventScroll:true});}
    }
  }));
  menu.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&menu.open){menu.open=false;summary.focus();}
  });
});

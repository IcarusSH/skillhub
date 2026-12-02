import{c as t,k as o,b as u,d as c,v as a,w as n,W as r,A as y}from"./main-DGy2sWsj.js";/**
 * @license lucide-react v0.344.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const f=t("Bookmark",[["path",{d:"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z",key:"1fy3hk"}]]);/**
 * @license lucide-react v0.344.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const h=t("Clock",[["circle",{cx:"12",cy:"12",r:"10",key:"1mglay"}],["polyline",{points:"12 6 12 12 16 14",key:"68esgv"}]]);/**
 * @license lucide-react v0.344.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const m=t("User",[["path",{d:"M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2",key:"975kel"}],["circle",{cx:"12",cy:"7",r:"4",key:"17ys0d"}]]);async function l(s){try{return{starred:await a(`${r}/skills/${s}/star`)}}catch(e){if(e instanceof y&&e.status===401)return{starred:!1};throw e}}async function k(s,e){e?await a(`${r}/skills/${s}/star`,{method:"DELETE",headers:n()}):await a(`${r}/skills/${s}/star`,{method:"PUT",headers:n()})}function g(s,e=!0){return o({queryKey:["skills",s,"star"],queryFn:()=>l(s),enabled:!!s&&e})}function v(s){const e=u();return c({mutationFn:i=>k(s,i),onSuccess:()=>{e.invalidateQueries({queryKey:["skills",s,"star"]}),e.invalidateQueries({queryKey:["skills"]}),e.invalidateQueries({queryKey:["skills","stars"]})}})}export{f as B,h as C,m as U,v as a,g as u};

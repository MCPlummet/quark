var z=Object.defineProperty;var N=e=>{throw TypeError(e)};var K=(e,s,i)=>s in e?z(e,s,{enumerable:!0,configurable:!0,writable:!0,value:i}):e[s]=i;var y=(e,s,i)=>K(e,typeof s!="symbol"?s+"":s,i),_=(e,s,i)=>s.has(e)||N("Cannot "+i);var d=(e,s,i)=>(_(e,s,"read from private field"),i?i.call(e):s.get(e)),D=(e,s,i)=>s.has(e)?N("Cannot add the same private member more than once"):s instanceof WeakSet?s.add(e):s.set(e,i),m=(e,s,i,l)=>(_(e,s,"write to private field"),l?l.call(e,i):s.set(e,i),i);/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function q(e,s){let i=e.slice(0,s).split(/\r?\n/);return[i.length,i.pop().length+1]}function F(e,s,i){let l=e.split(/\r?\n/),a="",n=(Math.log10(s+1)|0)+1;for(let r=s-1;r<=s+1;r++){let f=l[r-1];f&&(a+=r.toString().padEnd(n," "),a+=":  ",a+=f,a+=`
`,r===s&&(a+=" ".repeat(n+i+2),a+=`^
`))}return a}class u extends Error{constructor(i,l){const[a,n]=q(l.toml,l.ptr),r=F(l.toml,a,n);super(`Invalid TOML document: ${i}

${r}`,l);y(this,"line");y(this,"column");y(this,"codeblock");this.line=a,this.column=n,this.codeblock=r}static x(i,l,a){throw new u(i,{toml:l.s,ptr:a??l.p})}}/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function $(e){let s=e.p,i=e.s.charCodeAt(e.p++),l=i,a=i===39,n=i===e.s.charCodeAt(e.p)&&i===e.s.charCodeAt(e.p+1);n&&((i=e.s.charCodeAt(e.p+=2))===10?e.p++:i===13&&e.s.charCodeAt(e.p+1)===10&&(e.p+=2));let r="",f=e.p,o=0;for(;e.p<e.s.length;e.p++)if(i=e.s.charCodeAt(e.p),n&&(i===10||i===13&&e.s.charCodeAt(e.p+1)===10))o=o&&3;else if(i<32&&i!==9||i===127)u.x("control characters are not allowed in strings",e);else if((!o||o===3)&&i===l&&(!n||e.s.charCodeAt(e.p+1)===l&&e.s.charCodeAt(e.p+2)===l)){if(n&&(e.s.charCodeAt(e.p+3)===l&&e.p++,e.s.charCodeAt(e.p+3)===l&&e.p++),!o){let t=e.s.slice(f,e.p);r=r?r+t:t}return e.p+=n?3:1,r}else if(!o)!a&&i===92&&(r+=e.s.slice(f,f=e.p),o=1);else if(o===1)if(i===120||i===117||i===85){let t=e.p++-1,p=0,h=i===120?2:i===117?4:8;for(let b=0;b<h;b++,e.p++){let g=e.s.charCodeAt(e.p),E=g>=48&&g<=57?g-48:g>=65&&g<=70?g-65+10:g>=97&&g<=102?g-97+10:-1;E<0&&u.x("invalid non-hex character in unicode escape",e),p=p<<4|E}(p<0||p>1114111||p>=55296&&p<=57343)&&u.x("invalid unicode escape",e,t),r+=String.fromCodePoint(p),f=e.p--,o=0}else n&&(i===32||i===9)?o=2:(i===98?r+="\b":i===116?r+="	":i===110?r+=`
`:i===102?r+="\f":i===114?r+="\r":i===101?r+="\x1B":i===34?r+='"':i===92?r+="\\":u.x("unrecognised escape sequence",e),f=e.p+1,o=0);else i!==32&&i!==9&&(o===2&&u.x("invalid escape: only line-ending whitespace may be escaped",e,f),o=!a&&i===92?1:0,f=e.p);u.x("unfinished string",e,s)}/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */let R=/^(\d{4}-\d{2}-\d{2})?[Tt ]?(?:(\d{2}):\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|z|[-+]\d{2}:\d{2})?$/i;var w,v,A;const T=class T extends Date{constructor(i,l,a){let n=!0,r=!0,f="Z",o;if(typeof i=="string")if(l)e:{if(l<3){if(+i.slice(11,13)>23){i="";break e}l===2?(f=null,i+="Z"):(o=i.charCodeAt(i.length-1))!==90&&o!==122&&(f=i.slice(i.length-6)),a&&(i=i.slice(0,10)+"T"+i.slice(11))}else l===4&&(i=+i.slice(0,2)>23?"":`0000-01-01T${i}Z`);n=l!==4,r=l!==3}else{let t=i.match(R);t?(t[1]||(n=!1,i=`0000-01-01T${i}`),r=!!t[2],r&&i[10]===" "&&(i=i.replace(" ","T")),t[2]&&+t[2]>23?i="":(f=t[3]||null,!f&&r&&(i+="Z"))):i=""}super(i);D(this,w,!1);D(this,v,!1);D(this,A,null);isNaN(this.getTime())||(m(this,w,n),m(this,v,r),m(this,A,f))}isDateTime(){return d(this,w)&&d(this,v)}isLocal(){return!d(this,w)||!d(this,v)||!d(this,A)}isDate(){return d(this,w)&&!d(this,v)}isTime(){return d(this,v)&&!d(this,w)}isValid(){return d(this,w)||d(this,v)}toISOString(){let i=super.toISOString();if(this.isDate())return i.slice(0,10);if(this.isTime())return i.slice(11,23);if(d(this,A)===null)return i.slice(0,-1);if(d(this,A)==="Z"||d(this,A)==="z")return i;let l=+d(this,A).slice(1,3)*60+ +d(this,A).slice(4,6);return l=d(this,A)[0]==="-"?l:-l,new Date(this.getTime()-l*6e4).toISOString().slice(0,-1)+d(this,A)}static wrapAsOffsetDateTime(i,l="Z"){let a=new T(i);return m(a,A,l),a}static wrapAsLocalDateTime(i){let l=new T(i);return m(l,A,null),l}static wrapAsLocalDate(i){let l=new T(i);return m(l,v,!1),m(l,A,null),l}static wrapAsLocalTime(i){let l=new T(i);return m(l,w,!1),m(l,A,null),l}};w=new WeakMap,v=new WeakMap,A=new WeakMap;let S=T;/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function C(e,s=10){return s===16?e>47&&e<58||e>64&&e<71||e>96&&e<103:e>47&&e<48+s}function L(e,s){return e===32||e===9||e===10||e===13||s&&(e===s||e===44)||e===35}function Z(e,s){let i=e.p,l=e.s.charCodeAt(e.p);if(l===91||l===123){e.d--||u.x("document contains excessively nested structures. aborting.",e);let a=l===91?Q(e):J(e);return e.d++,a}return l===34||l===39?$(e):l===116?((e.s.charCodeAt(++e.p)!==114||e.s.charCodeAt(++e.p)!==117||e.s.charCodeAt(++e.p)!==101)&&u.x("invalid value",e,i),e.p++,!0):l===102?((e.s.charCodeAt(++e.p)!==97||e.s.charCodeAt(++e.p)!==108||e.s.charCodeAt(++e.p)!==115||e.s.charCodeAt(++e.p)!==101)&&u.x("invalid value",e,i),e.p++,!1):l===43||l===45?j(e,e.p,e.s.charCodeAt(++e.p),44-l,s):e.s.charCodeAt(e.p+4)===45&&e.s.charCodeAt(e.p+7)===45?U(e,l,s):e.s.charCodeAt(e.p+2)===58?G(e,l,s):j(e,e.p,l,0,s)}function j(e,s,i,l,a){let n=i,r=0,f=!1;if(n===105)return(e.s.charCodeAt(++e.p)!==110||e.s.charCodeAt(++e.p)!==102)&&u.x("invalid value",e,s),e.p++,(l||1)/0;if(n===110)return(e.s.charCodeAt(++e.p)!==97||e.s.charCodeAt(++e.p)!==110)&&u.x("invalid value",e,s),e.p++,NaN;if(n===48){if(++e.p>=e.s.length||L(n=e.s.charCodeAt(e.p),a))return e.bi===!0?0n:0;if(!l){if(n===120)return I(e,s,16,a);if(n===98)return I(e,s,2,a);if(n===111)return I(e,s,8,a)}n===46?r=2:n===101||n===69?r=4:u.x("illegal leading zero",e,s)}else C(n)||u.x("invalid value",e,s);for(;++e.p<e.s.length&&(n=e.s.charCodeAt(e.p),!L(n,a));)r||(r=1),n===95?(r&1||u.x("illegal underscore",e),r+=11,f=!0):r===1&&n===46?r=2:(r===1||r===3)&&(n===101||n===69)?r=4:r===4&&(n===43||n===45)?r=6:C(n)?r>9?r-=11:r&1||r++:u.x("illegal character in numeric literal",e);if(!r){let t=(i-48)*(l||1);return e.bi===!0?BigInt(t):t}r&1||u.x("unfinished numeric value",e,s);let o=e.s.slice(s,e.p);return f&&(o=o.replaceAll("_","")),r>1?parseFloat(o):M(e,o,10,s)}function I(e,s,i,l){let a,n=1;for(;++e.p<e.s.length&&(a=e.s.charCodeAt(e.p),!L(a,l));)a===95?(n&1&&u.x("illegal underscore",e),n=3):C(a,i)?n&1&&n--:u.x("illegal character in numeric literal",e);n&1&&u.x("unfinished numeric value",e);let r=e.s.slice(s+2,e.p);return n&&(r=r.replaceAll("_","")),M(e,r,i,s)}function M(e,s,i,l){if(e.bi!==!0)e:{let a=parseInt(s,i);if(!Number.isSafeInteger(a)){if(e.bi)break e;u.x("integer value cannot be represented losslessly",e,l)}return a}return BigInt(i===10?s:(i===2?"0b":i===8?"0o":"0x")+s)}function U(e,s,i){let l=e.p++,a;if(!C(s)||!C(e.s.charCodeAt(e.p++))||!C(e.s.charCodeAt(e.p++))||!C(e.s.charCodeAt(e.p++)))return j(e,e.p=l,s,0,i);if(e.p+=5,C(e.s.charCodeAt(e.p++))||u.x("invalid date-time: date part is malformed",e,l),e.p>=e.s.length||((s=e.s.charCodeAt(e.p))!==32||(a=!0,!C(e.s.charCodeAt(e.p+1))))&&s!==84&&s!==116){let r=e.s.slice(l,e.p);return O(e,r,3,!1,l)}if(e.s.charCodeAt(e.p+=3)!==58&&u.x("invalid date-time: time part is malformed",e,l),e.s.charCodeAt(e.p+=3)===58&&(e.p+=3),e.s.charCodeAt(e.p)===46)for(;C(e.s.charCodeAt(++e.p)););if(s=e.s.charCodeAt(e.p)){if(s===90||s===122){let r=e.s.slice(l,++e.p);return O(e,r,1,a,l,"[+00:00]")}if(s===43||s===45){let r=e.s.slice(l,e.p+=6);return O(e,r,1,a,l,!e.ld&&"["+e.s.slice(e.p-6,e.p)+"]")}}let n=e.s.slice(l,e.p);return O(e,n,2,a,l)}function G(e,s,i){let l=e.p;if(!C(s)||!C(e.s.charCodeAt(++e.p)))return j(e,--e.p,s,0,i);if(e.s.charCodeAt(e.p+=4)===58&&(e.p+=3),e.s.charCodeAt(e.p)===46)for(;C(e.s.charCodeAt(++e.p)););let a=e.s.slice(l,e.p);return O(e,a,4,!1,l)}function O(e,s,i,l,a,n){if(e.ld){let r=new S(s,i,l);return r.isValid()||u.x("invalid date",e,a),r}try{switch(n&&(s+=n),i){case 1:return Temporal.ZonedDateTime.from(s);case 2:return Temporal.PlainDateTime.from(s);case 3:return Temporal.PlainDate.from(s);case 4:return Temporal.PlainTime.from(s)}}catch(r){u.x(r instanceof Error?r.message:""+r,e,a)}}/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function H(e){for(;e.p<e.s.length;e.p++){let s=e.s.charCodeAt(e.p);if(s===10)break;if(s===13&&e.s.charCodeAt(e.p+1)===10){e.p++;break}(s<32&&s!==9||s===127)&&u.x("control characters are not allowed in comments",e)}}function k(e,s,i){let l;for(;e.p<e.s.length;){for(;e.p<e.s.length&&((l=e.s.charCodeAt(e.p))===32||l===9||!s&&(l===10||l===13&&e.s.charCodeAt(e.p+1)===10));)e.p++;if(i||l!==35)break;H(e)}}/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function B(e,s=61){let i,l=0,a=[],n,r=e.s.charCodeAt(i=e.p);do{if(r===s)return l||u.x("unexpected end of key",e),l===1&&a.push(e.s.slice(n,e.p)),e.p++,a;r===46?(l||u.x("illegal empty bare key",e),l===1&&a.push(e.s.slice(n,e.p)),l=0):!l&&(r===34||r===39)?(r===e.s.charCodeAt(e.p+1)&&r===e.s.charCodeAt(e.p+2)&&u.x("illegal quoted key: multiline strings are not allowed",e),a.push($(e)),l=2,e.p--):r===32||r===9?l===1&&(a.push(e.s.slice(n,e.p)),l=2):l===2||r<48&&r!==45||r>57&&r<65||r>90&&r<97&&r!==95||r>122?u.x("illegal character in key",e):l||(l=1,n=e.p)}while(r=e.s.charCodeAt(++e.p));u.x("incomplete key-value: cannot find end of key",e,i)}function J(e){let s=e.p++,i=Object.create(null),l=new Set,a;for(;e.p<e.s.length;){if(k(e),(a=e.s.charCodeAt(e.p))===125)return e.p++,i;let n,r=i,f=!1,o=e.p,t=B(e);for(let h=0;h<t.length;h++){h&&(r=f?r[n]:r[n]=Object.create(null)),n=t[h],(f=Object.hasOwn(r,n))&&(typeof r[n]!="object"||l.has(r[n]))&&u.x("trying to redefine an already defined value",e,o);let b=n==="__proto__";if(e.uk&&(b||n==="constructor")){r=e.uk!==1&&u.x("document contains an unsafe property",e,o);break}!f&&b&&Object.defineProperty(r,n,{enumerable:!0,configurable:!0,writable:!0})}f&&u.x("trying to redefine an already defined value",e,o),k(e,!0,!0);let p=Z(e,125);if(r&&typeof(r[n]=p)=="object"&&l.add(p),k(e),(a=e.s.charCodeAt(e.p++))===125)return i;a!==44&&u.x("expected comma or end of structure",e,e.p-1)}u.x("unfinished table",e,s)}function Q(e){let s=e.p++,i=[],l;for(;e.p<e.s.length;){if(k(e),(l=e.s.charCodeAt(e.p))===93)return e.p++,i;if(i.push(Z(e,93)),k(e),(l=e.s.charCodeAt(e.p++))===93)return i;l!==44&&u.x("expected comma or end of structure",e,e.p-1)}u.x("unfinished array",e,s)}/*!
 * Copyright (c) Squirrel Chat et al., All rights reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */function P(e,s,i,l,a){var p,h;let n=i,r=l,f,o=!1,t;for(let b=0;b<s.length;b++){if(b){if(n=o?n[f]:n[f]=Object.create(null),r=(t=r[f]).c,a===0&&(t.t===1||t.t===2))return null;if(t.t===2){let g=n.length-1;n=n[g],r=r[g].c}}if(f=s[b],(o=Object.hasOwn(n,f))&&((p=r[f])==null?void 0:p.t)===0&&((h=r[f])!=null&&h.d))return null;if(!o){let g=f==="__proto__";if(e.uk&&(g||f==="constructor"))return!1;g&&(Object.defineProperty(n,f,{enumerable:!0,configurable:!0,writable:!0}),Object.defineProperty(r,f,{enumerable:!0,configurable:!0,writable:!0})),r[f]={t:b<s.length-1&&a===2?3:a,d:!1,i:0,c:Object.create(null)}}}if(t=r[f],t.t!==a&&!(a===1&&t.t===3)||(a===2&&(t.d||(t.d=!0,n[f]=[]),n[f].push(n=Object.create(null)),t.c[t.i++]=t={t:1,d:!1,i:0,c:Object.create(null)}),t.d))return null;if(t.d=!0,a===1)n=o?n[f]:n[f]=Object.create(null);else if(a===0&&o)return null;return[f,n,t.c]}function V(e,s,i){(s===null||e.uk===2)&&u.x(s===null?"trying to redefine an already defined table or value":"document contains an unsafe property",e,i)}function X(e,s={}){let i={s:e,p:0,d:s.maxDepth??1e3,bi:s.integersAsBigInt??!1,ld:s.useLegacyDate??!0,uk:s.unsafeKeyBehaviour==="throw"?2:s.unsafeKeyBehaviour==="drop"?1:0},l=Object.create(null),a=Object.create(null),n,r=!1,f=l,o=a;for(e.charCodeAt(0)===65279&&i.p++,k(i);i.p<e.length;){if(e.charCodeAt(i.p)===91){let t=e.charCodeAt(++i.p)===91;n=i.p+=+t,r=!1;let p=B(i,93);t&&(e.charCodeAt(i.p)!==93&&u.x("expected end of table array declaration",i),i.p++);let h=P(i,p,l,a,t?2:1);h?(o=h[2],f=h[1]):(V(i,h,n),r=!0)}else{n=i.p;let t=B(i),p=P(i,t,f,o,0);!p&&!r&&V(i,p,n),k(i,!0,!0);let h=Z(i,void 0);p&&!r&&(p[1][p[0]]=h)}k(i,!0),i.p<e.length&&(n=e.charCodeAt(i.p))!==10&&(n!==13||e.charCodeAt(i.p+1)!==10)&&u.x("each key-value declaration must be followed by an end-of-line",i),k(i)}return l}export{S as TomlDate,u as TomlError,X as parse};

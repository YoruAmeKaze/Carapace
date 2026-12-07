window.carapaceUnderwaterShader = [
        // ── Underwater: deep sea facility atmosphere ──
        // background vertical gradient — darker at bottom (depth), slightly lighter upper
        'float vy=vUv.y;vec3 bgColor=mix(vec3(.004,.009,.022),vec3(.007,.016,.036),smoothstep(.1,.82,vy));',
        // narrow cold light column entering from upper-left (facility window / surface refraction)
        'float lb=p.x/aspect+.26+p.y*.22;float lightBeam=exp(-lb*lb*140.)*smoothstep(0.,.72,vy)*.04;',
        // soft diffuse ambient from upper region
        'float aR=length(p-vec2(-.12*aspect,.34));float ambientL=exp(-aR*aR/.2)*.022;',
        // layered caustic noise — two octaves moving at different speeds and directions
        'float n1=vnoise(vec2(p.x*3.2+uTime*.038,p.y*2.6-uTime*.029));float n2=vnoise(vec2(p.x*5.1-uTime*.052,p.y*4.1+uTime*.041));',
        'float caustic=pow(max(0.,n1*.7+n2*.3-.38),2.2)*.026*smoothstep(.12,.58,vy)*(1.-smoothstep(0.,.42*aspect,abs(p.x)));',
        // faint structural geometry: floor, ceiling suggestion, side walls
        'float structure=smoothstep(.004,0.,abs(p.y+.26))*.036+smoothstep(.003,0.,abs(p.y-.32))*.02+(smoothstep(.004,0.,abs(p.x+.37*aspect))+smoothstep(.004,0.,abs(p.x-.37*aspect)))*.016;',
        // 6 slowly drifting suspended particles
        'float parts=0.;for(int i=0;i<6;i++){float fi=float(i);vec2 pp=vec2((hash(vec2(fi*1.37,fi*2.71))*2.-1.)*aspect*.82+sin(uTime*(.011+hash(vec2(fi+.5,.5))*.007)+fi*2.1)*.07,(hash(vec2(fi*3.17,fi*.93))*2.-1.)*.75+cos(uTime*(.009+hash(vec2(fi+.5,1.5))*.006)+fi*1.4)*.05);parts+=exp(-dot(p-pp,p-pp)/.000018)*.11*(0.48+0.52*sin(uTime*.28+fi));}',
        // orbital ring geometry — dimmed, serve as facility structure outlines
        'float wGeom=ring(p,.13,.0018)*.38+ring(p,.27,.0014)*.26+ring(p,.46,.001)*.17+ring(p,.68,.00075)*.1+lseg(p,.22,.0008)*.48+lseg(p,-.51,.0007)*.36;',
        // pulse wave for underwater (same trigger, cyan-blue color)
        'float wWaveDelta=length(p)-pulseT*maxR;float wWW=.042;',
        'float wWave2=exp(-(wWaveDelta*wWaveDelta)/(2.*wWW*wWW))*sin(3.14159265*pulseT);float wBurst2=exp(-pow(length(p)/.025,2.))*exp(-pulseT*5.);',
        'float wBright=wGeom*(.058+.02*breathe+thinkExtra*.1)+wGeom*(wWave2*.88+wBurst2*.65)+caustic+parts+structure;',
        'vec3 waterColor=bgColor+vec3(.3,.58,.9)*wBright+vec3(.18,.46,.82)*(lightBeam+ambientL);',
]

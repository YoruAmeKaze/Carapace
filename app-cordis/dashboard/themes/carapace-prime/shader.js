window.carapacePrimeShader = [
        // ── Carapace Prime: 3 rotating arc segments at (28,28) + 2 fixed lines ──
        'vec2 monoCenter=vec2(aspect*(28./uResolution.x-.5),.5-28./uResolution.y);vec2 ml=p-monoCenter;vec2 monoQ=vec2(ml.x*cos(rotation)+ml.y*sin(rotation),-ml.x*sin(rotation)+ml.y*cos(rotation));',
        'float monoGeometry=arc(monoQ,.022,.12,1.72,0.,.0022)+arc(monoQ,.022,2.22,3.82,0.,.0022)+arc(monoQ,.022,4.32,5.92,0.,.0022);monoGeometry+=lseg(ml,.72,.0012)*.18+lseg(ml,-.72,.0012)*.12;',
        'float mR=length(ml);float pulseT=clamp(uPulse,0.,1.);float maxR=length(vec2(aspect*.84,.86));float waveRadius=pulseT*maxR;',
        'float mWave=exp(-pow((mR-waveRadius)/.045,2.))*sin(3.14159265*pulseT);float mBurst=exp(-pow((mR-.022)/.025,2.))*exp(-pulseT*6.);',
        'float mStatic=monoGeometry*(.12+.08*breathe+.08*thinkRamp*uThinking);float mOrdered=monoGeometry*(mWave*1.6+mBurst*1.4);float mCenter=(arc(monoQ,.022,.12,1.72,0.,.0038)+arc(monoQ,.022,2.22,3.82,0.,.0038)+arc(monoQ,.022,4.32,5.92,0.,.0038))*(.85+.35*breathe+.35*uThinking*thinkRamp);',
        'float mBright=mStatic+mOrdered+mCenter;vec3 monoColor=vec3(.008)+vec3(1.0)*mBright;',
]

// A quiet ground, one for dark and one for light.
const scene = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice"><style> .a { stop-color: #18171d } .b { stop-color: #17171d } .c { stop-color: #17171c } .d { stop-color: #17161c } .e { stop-color: #16161c } .f { stop-color: #16161b } #daylight stop { stop-color: #18181e } @media (prefers-color-scheme: light) { .a { stop-color: #f9f9ff } .b { stop-color: #f9f8ff } .c { stop-color: #f8f8ff } .d { stop-color: #f8f7fe } .e { stop-color: #f7f7fe } .f { stop-color: #f6f6fe } #daylight stop { stop-color: #f9f9ff } } .lift{fill:#fff;opacity:0.045}@media (prefers-color-scheme: light){.lift{opacity:0}}</style>',
  '<defs>',
  '<linearGradient id="ground" x1="60%" y1="0%" x2="40%" y2="100%"><stop offset="0%" class="a"/><stop offset="18%" class="b"/><stop offset="38%" class="c"/><stop offset="59%" class="d"/><stop offset="80%" class="e"/><stop offset="100%" class="f"/></linearGradient>',
  '<radialGradient id="daylight" cx="-8%" cy="72%" r="124%"><stop offset="0%" stop-opacity=".84"/><stop offset="10%" stop-opacity=".82"/><stop offset="20%" stop-opacity=".76"/><stop offset="30%" stop-opacity=".67"/><stop offset="40%" stop-opacity=".55"/><stop offset="50%" stop-opacity=".42"/><stop offset="60%" stop-opacity=".29"/><stop offset="70%" stop-opacity=".17"/><stop offset="80%" stop-opacity=".08"/><stop offset="90%" stop-opacity=".02"/><stop offset="100%" stop-opacity="0"/></radialGradient>',
  '</defs>',
  '<rect width="1600" height="1000" fill="url(#ground)"/>',
  '<rect width="1600" height="1000" fill="url(#daylight)"/>',
  '<rect class="lift" width="1600" height="1000"/></svg>',
].join('')

export const CHAT = { scene, glass: { blur: 0, opacity: 0 }, style: { Heading: { fontSize: 20, lineHeight: 28, fontWeight: 'semibold' } } }

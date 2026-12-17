// The page's typefaces, bundled: the build copies each font file into dist/ui/assets and the
// page loads it from Depth Chart itself, never from another address. Each package's CSS
// declares its family as "<Name> Variable", with its weight axis.
//
// To change a typeface, swap the package here and in package.json (a dev dependency), then
// name the new family first in the font stacks in styles/tokens.css.
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/jetbrains-mono/wght.css';

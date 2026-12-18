// The page's script, browser code as it would run in Chrome.
const view = document.getElementById("view");
const gl = view.getContext("webgl2", { antialias: false });
const map = document.getElementById("map").getContext("2d");
map.fillStyle = "#3b5a40"; map.fillRect(0, 0, 200, 200);
map.font = "26px Georgia"; map.textAlign = "center"; map.lineWidth = 6; map.strokeStyle = "#2a271d"; map.fillStyle = "#fff3d3";
map.strokeText("CAERWYN", 100, 90); map.fillText("CAERWYN", 100, 90);
map.shadowColor = "rgba(0,0,0,0.8)"; map.shadowBlur = 6;
map.beginPath(); map.arc(100, 140, 20, 0, Math.PI * 2); map.fillStyle = "#ffca54"; map.fill();
let frame = 0;
function draw() {
  view.width = Math.round(view.clientWidth * devicePixelRatio);
  view.height = Math.round(view.clientHeight * devicePixelRatio);
  gl.viewport(0, 0, view.width, view.height);
  gl.clearColor(0.15, 0.3, 0.35, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(40, 40, 200, 120);
  gl.clearColor(0.9, 0.4, 0.2, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.disable(gl.SCISSOR_TEST);
  frame++;
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

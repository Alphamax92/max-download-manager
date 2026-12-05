from PIL import Image, ImageDraw

size = (256, 256)
img = Image.new('RGBA', size, (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

# Draw rounded rectangle background (obsidian)
draw.rounded_rectangle([(8, 8), (248, 248)], radius=56, fill=(12, 14, 20, 255), outline=(32, 38, 54, 255), width=4)

# Draw subtle inner ring
draw.rounded_rectangle([(14, 14), (242, 242)], radius=50, fill=None, outline=(16, 185, 129, 60), width=2)

# Lightning bolt coordinates
bolt = [
    (142, 36),   # top point
    (80, 136),   # left middle notch
    (126, 136),  # inner right step
    (114, 220),  # bottom point
    (176, 114),  # right middle notch
    (134, 114)   # inner left step
]

draw.polygon(bolt, fill=(16, 185, 129, 255))

img.save(r'C:\Users\maxvi\.gemini\antigravity\scratch\mdm\assets\icon.png', 'PNG')
img.save(r'C:\Users\maxvi\.gemini\antigravity\scratch\mdm\assets\icon.ico', format='ICO', sizes=[(16,16), (32,32), (48,48), (64,64), (128,128), (256,256)])
print('Generated icon.png and icon.ico successfully')

"""Build the selection preview from bundled cards, preserving original images.

Development-only dependency: Pillow. Supply a local CJK font with --font on Linux.
The font is used for rasterization only and is not copied to the release.
"""
from pathlib import Path
import argparse
import json
import re
import shutil
from PIL import Image, ImageDraw, ImageFont


def generate(root, font_path, source=None, fictional=False):
    root = Path(root)
    cards = root / 'demo/cards'
    cards.mkdir(parents=True, exist_ok=True)
    def font(size):
        return ImageFont.truetype(str(font_path), size)
    def card(number):
        image = Image.new('RGB', (1600, 820), 'white')
        draw = ImageDraw.Draw(image)
        draw.text((64, 38), '阅桥 · 模拟答卷', font=font(34), fill='#1a1c1f')
        draw.text((1120, 44), f'虚构示例  {number:02d} / 48', font=font(26), fill='#656565')
        draw.line((64, 108, 1536, 108), fill='#d8d8d8', width=2)
        text = [
            '37. 模拟出租车计费：起步 3 千米收费 18 元，超出部分每千米 3.1 元。',
            '乘客共支付 49 元，求行驶距离。（6 分）',
        ]
        for i, line in enumerate(text):
            draw.text((64, 142+i*55), line, font=font(32), fill='#303030')
        answers = [
            ['49－18＝31（元）', '31÷3.1＝10（千米）', '3＋10＝13（千米）', '答：13 千米。'],
            ['49－18＝31（元）', '31÷3.1＝10（千米）', '答：10 千米。'],
            ['49÷3.1≈15.81（千米）', '答：约 15.81 千米。'],
            ['49－18＝31', '31÷3.1＝10', '3＋10＝13', '答：13。'],
            [],
            ['49－18＝31（元）', '31÷3.1＝10（千米）', '3＋10＝14（千米）', '答：14 千米。'],
        ][(number-1) % 6]
        for i, line in enumerate(answers):
            draw.text((100, 302+i*88), line, font=font(44), fill='#273c59')
        draw.text((64, 750), '程序生成的虚构材料，不对应真实学生或考试。', font=font(24), fill='#757575')
        return image
    if source:
        originals = sorted(Path(source).glob('*.jpg'), key=lambda path: int(re.search(r'\((\d+)\)', path.stem).group(1)) if re.search(r'\((\d+)\)', path.stem) else 0)
        if len(originals) != 48:
            raise ValueError('Expected exactly 48 original JPG images')
        for number, original in enumerate(originals, 1):
            shutil.copy2(original, cards / f'{number:02d}.jpg')
    elif fictional:
        for number in range(1, 49):
            card(number).save(cards / f'{number:02d}.jpg', quality=90)
    elif not all((cards / f'{number:02d}.jpg').is_file() for number in range(1,49)):
        raise ValueError('Missing bundled originals; supply --source or explicitly use --fictional')
    rows = [{'id':f'{i:03d}','file':f'cards/{i:02d}.jpg'} for i in range(1,49)]
    (root / 'demo/cards.js').write_text('// Bundled answer-card images used by the grading simulator.\nexport const CARDS = '+json.dumps(rows,indent=2)+';\n',encoding='utf-8')
    (cards / 'README.md').write_text('# 模拟阅卷图片\n\n48 张答题卡来自用户提供的原图，按原文件序号排列，保留原始 JPG 内容。图片素材的权益独立于项目代码许可证。dev/generate-demo.py 默认仅重建选择示例，不覆盖这些原图；只有显式使用 --fictional 时才生成替代图片。\n',encoding='utf-8')
    preview = Image.new('RGB', (1200, 720), '#f5f5f5')
    draw = ImageDraw.Draw(preview)
    draw.rectangle((0,0,1200,64),fill='#00a5aa')
    draw.text((28,14),'模拟阅卷',font=font(26),fill='white')
    with Image.open(cards/'01.jpg') as original:
        original.thumbnail((860,441))
        preview.paste(original,(24+(860-original.width)//2,150+(441-original.height)//2))
    draw = ImageDraw.Draw(preview)
    draw.rounded_rectangle((914,175,1176,540),radius=12,fill='white')
    draw.text((944,200),'本题得分',font=font(24),fill='#333333')
    draw.rounded_rectangle((942,260,1148,320),radius=8,fill='#f2f2f2')
    draw.text((1024,269),'6',font=font(30),fill='#333333')
    draw.rounded_rectangle((942,400,1148,458),radius=8,fill='#00a5aa')
    draw.text((1015,410),'提交',font=font(26),fill='white')
    for box,label in [((24,150,884,591),'答题图片'),((942,260,1148,320),'分数框'),((942,400,1148,458),'提交按钮')]:
        draw.rounded_rectangle(box,radius=8,outline='#c32924',width=5)
        x,y=box[:2];width=draw.textlength(label,font=font(23))+24
        draw.rounded_rectangle((x,y-39,x+width,y),radius=5,fill='#c32924')
        draw.text((x+12,y-36),label,font=font(23),fill='white')
    (root/'images').mkdir(exist_ok=True)
    preview.save(root / 'images/grading-example.png')


if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path(__file__).resolve().parent.parent/'extension')
    parser.add_argument('--font',type=Path,default=Path('C:/Windows/Fonts/msyh.ttc'))
    inputs=parser.add_mutually_exclusive_group()
    inputs.add_argument('--source',type=Path,help='Import 48 supplied JPG originals without re-encoding')
    inputs.add_argument('--fictional',action='store_true',help='Explicitly replace originals with generated fictional cards')
    args=parser.parse_args()
    if not args.font.is_file():
        parser.error('Specify a local CJK font with --font. No font is redistributed.')
    generate(args.root,args.font,args.source,args.fictional)
    print('Updated bundled cards and the platform-selection example.')

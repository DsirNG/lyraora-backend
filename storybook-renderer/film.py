"""Layered 2D animation with a shared character rig and a continuous clock."""
import json
import os
import random
import subprocess
import sys
import tempfile
from functools import lru_cache
from math import sin, cos, pi
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageColor
from voice import soundtrack

W, H, FPS = 1280, 720, 24
FONT = os.getenv("STORYBOOK_FONT", "C:/Windows/Fonts/msyhbd.ttc" if os.name == "nt"
                 else "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc")
PALETTES = {
    "night": ["#101535","#254978","#cb8d94","#21375b","#172944","#0b192e"],
    "dawn": ["#514280","#cd8289","#ffd8a0","#865978","#4a4064","#2d2647"],
    "day": ["#3f96be","#85cdd2","#fff2c5","#4d9291","#236872","#103b4c"],
}
ACTORS = {"fox":("#ec753b","#ae432a"),"cat":("#d29862","#915135"),"rabbit":("#e4d6cb","#ad9ba5")}
FIELDS = {"place":{"lake","forest","hill"}, "action":{"walk","run","look","wait","jump"},
          "focus":{"moon","firefly","reflection","star"}, "light":set(PALETTES)}


def validate(book):
    if not isinstance(book, dict) or book.get("actor") not in ACTORS or book.get("language") not in ("zh-CN","en-US"):
        raise ValueError("Invalid story")
    title, scenes = book.get("title"), book.get("scenes")
    if not isinstance(title,str) or not 1 <= len(title.strip()) <= 48 or not isinstance(scenes,list) or not 2 <= len(scenes) <= 12:
        raise ValueError("Invalid title or scene count")
    for s in scenes:
        if not isinstance(s,dict) or any(s.get(k) not in choices for k,choices in FIELDS.items()):
            raise ValueError("Unknown scene option")
        text = s.get("narration")
        if not isinstance(text,str) or not 1 <= len(text.strip()) <= 96:
            raise ValueError("Invalid narration")


def ease(u):
    u = min(1,max(0,u))
    return u*u*(3-2*u)


def oval(d,x,y,rx,ry,color):
    d.ellipse((x-rx,y-ry,x+rx,y+ry),fill=color)


@lru_cache(12)
def scenery(place,light):
    sky,mid,horizon,far,near,ground = PALETTES[light]
    data = np.array([ImageColor.getrgb(c) for c in (sky,mid,horizon,mid,ground)],float)
    gradient = np.stack([np.interp(np.arange(H),[0,240,401,425,720],channel) for channel in data.T],axis=1)
    im = Image.fromarray(gradient.astype("uint8")[:,None,:]).resize((W,H))
    d = ImageDraw.Draw(im,"RGBA")
    r = random.Random(51)
    if light != "day":
        for _ in range(250):
            x,y = r.randrange(W),r.randrange(300)
            a = r.randrange(70,205)
            oval(d,x,y,1,1,(255,255,218,a))
    for radius in range(205,56,-5):
        oval(d,914,157,radius,radius,(255,220,154,4))
    oval(d,914,157,57,57,"#fff3c9")
    for _ in range(13):
        x,y=r.randint(875,948),r.randint(122,192)
        oval(d,x,y,r.randint(3,10),5,(240,186,117,50))
    for layer,color in enumerate((far,near)):
        points=[]
        for x in range(-5,W+8,5):
            y=316+layer*49+32*sin(x/145+layer)+13*sin(x/53)+r.randint(-3,3)
            points.append((x,y))
        d.polygon(points+[(W,416),(0,416)],color)
        for x,y in points:
            h=r.randint(4,38)
            d.polygon([(x-7,y+3),(x,y-h),(x+7,y+3)],color)
    if place=="lake":
        for _ in range(470):
            x,y=r.randint(0,W),r.randint(418,H)
            d.line((x,y,x+r.randint(3,52),y),(159,202,236,r.randint(10,53)),2)
    else:
        d.rectangle((0,407,W,H),near)
    for side in (0,1):
        for _ in range(14 if place=="forest" else 5):
            x = r.randint(-50,390 if place=="forest" else 170)
            if side: x=W-x
            base = r.randint(420,558)
            h = r.randint(220,580)
            color=near if base<480 else ground
            d.rectangle((x-6,base-h,x+6,base),color)
            for j in range(8):
                w=16+j*9
                y=base-h+j*h/10
                d.polygon([(x,y-12),(x-w,y+h*.22),(x+w,y+h*.22)],color)
    bank=Image.new("RGBA",(W,H))
    bd=ImageDraw.Draw(bank)
    for x in range(0,W,3):
        y=549+int(7*sin(x/160)+2*sin(x/31))
        if place=="lake": y+=int(104*ease((x-620)/400))
        bd.rectangle((x,y,x+3,H),ground)
        h=r.randint(3,22)
        bd.polygon([(x-3,y+4),(x-r.randint(-4,11),y-h),(x+3,y+6)],ground)
        if r.random()<.12:
            oval(bd,x,y-h,2,2,"#ffc87d")
    for _ in range(145):
        x=r.randrange(W)
        bd.line((x,720,x+r.randrange(-35,35),r.randrange(644,720)),"#091426",4)
    return im,bank


def character(kind,clock,stride,motion,gaze,blink):
    coat,dark=ACTORS[kind]
    cream="#fff0ca"
    img=Image.new("RGBA",(440,360))
    d=ImageDraw.Draw(img)
    # Tail follows the hips, with a separate tip.
    shift=10*sin(clock*2)+12*motion
    if kind=="rabbit":
        oval(d,127,239,29,28,cream)
    else:
        d.polygon([(196,247),(120,271),(66,252),(32,221+shift),(14,159+shift),
                   (77,177+shift),(123,202),(179,226)],coat)
        d.polygon([(14,159+shift),(77,177+shift),(91,186+shift),(67,194+shift),
                   (80,207+shift),(54,206+shift),(55,238+shift),(32,221+shift)],cream)
    for far in (True,False):
        for front in (True,False):
            phase = stride + pi*(front+far)
            x=230 if front else 149
            x+= -7 if far else 7
            foot=x+30*sin(phase)*motion
            y=318-27*max(0,cos(phase))*motion
            knee=x+(15 if front else -11)+9*sin(phase)*motion
            d.line([(x,239),(knee,277),(foot,y)],dark if far else coat,24,joint="curve")
            oval(d,foot+4,y,17,9,"#472c39")
        if far:
            oval(d,190,232,83,53,coat)
            oval(d,238,223,34,48,cream)
    # Articulated head and ears rotate around the neck.
    head=Image.new("RGBA",(244,222))
    h=ImageDraw.Draw(head)
    for x in (59,161):
        if kind=="rabbit":
            oval(h,x,60,21,60,coat)
            oval(h,x,54,10,42,"#e3a398")
        else:
            h.polygon([(x-37,104),(x-22,14),(x+38,84)],coat)
            h.polygon([(x-24,86),(x-18,40),(x+12,79)],"#72383e")
    oval(h,114,131,94,73,coat)
    h.polygon([(20,124),(40,150),(103,143),(177,175),(221,153),(188,194),(119,208),(52,181)],cream)
    oval(h,178,168,48,25,cream)
    oval(h,220,156,10,7,"#252238")
    oval(h,159,137,10,2 if blink else 14,"#242137")
    if not blink: oval(h,162,131,3,4,"white")
    oval(h,130,158,12,5,"#f79168")
    h.arc((184,153,215,181),26,134,"#773739",2)
    img.alpha_composite(head.rotate(gaze,resample=Image.Resampling.BICUBIC,center=(112,180)),(137,10))
    d=ImageDraw.Draw(img)
    d.polygon([(236,211),(129,179+shift),(94,194+shift),(111,204+shift),(96,218+shift),(217,233)],"#ce4541")
    d.rounded_rectangle((189,202,278,226),10,"#fb6350")
    return img


@lru_cache(64)
def font(size):
    return ImageFont.truetype(FONT,size)


def render_frame(scene,book,clock,u,stride,motion,x,gaze,zoom,disturbance,fly):
    sky,bank=scenery(scene["place"],scene["light"])
    im=sky.copy()
    d=ImageDraw.Draw(im,"RGBA")
    if scene["place"]=="lake":
        for i in range(51):
            y=421+4*i
            cx=914+(1+disturbance*68)*sin(i*3+clock*4)
            w=max(0,57**2-(y-501)**2)**.5*(1+disturbance*.45*cos(i*6+clock*2))
            if w:
                d.line((cx-w,y,cx+w,y),(255,238,181,215-i),4 if disturbance<.2 else 3)
        for i in range(3):
            r=((clock*.52+i/3)%1)
            d.arc((890-r*250,510-r*39,890+r*250,510+r*39),5,171,(255,232,202,int(155*disturbance*(1-r))),3)
    im.paste(bank,mask=bank)
    d=ImageDraw.Draw(im,"RGBA")
    for i in range(28):
        xx=(i*191+clock*11)%W
        yy=290+(i*95)%238+22*sin(clock+i)
        oval(d,xx,yy,2,2,(255,235,138,int(115+108*sin(i+clock*2))))
    jump=110*sin(pi*ease((u-.15)/.7)) if scene["action"]=="jump" else 0
    bob=motion*5*abs(sin(stride)) + 2*sin(clock*3)
    oval(d,x,555,96-jump*.27,11,(0,0,0,94))
    puppet=character(book["actor"],clock,stride,motion,gaze,clock%3.9<.13)
    puppet=puppet.resize((308,252),Image.Resampling.LANCZOS)
    im.paste(puppet,(round(x-134),round(326-bob-jump)),puppet)
    if fly>0:
        fx=x+115+(1-fly)*480+15*sin(clock*3)
        fy=388+22*sin(clock*2)-90*(1-fly)
        for r in range(42,3,-3): oval(d,fx,fy,r,r,(255,218,75,int(fly*14)))
        oval(d,fx,fy,7,7,"#fffbd2")
        for side in (-1,1): oval(d,fx+side*6,fy-8,3+2*sin(clock*29),6,"#feffd5")
    if scene["focus"]=="star":
        sx,sy=1030-u*540,28+u*168
        d.line((sx,sy,sx+45,sy-14),"#ffda99",3)
        oval(d,sx,sy,5,5,"#fffce0")
    if zoom>1.003:
        w,h=W/zoom,H/zoom
        left,top=(W-w)*.48,(H-h)*.65
        im=im.resize((W,H),Image.Resampling.BILINEAR,box=(left,top,left+w,top+h))
    d=ImageDraw.Draw(im,"RGBA")
    if clock<1.6:
        title=book["title"]
        size=52
        while font(size).getlength(title)>1120: size-=2
        d.text((640,260),title,font=font(size),fill="white",anchor="mm",stroke_width=3,stroke_fill="#192439")
    else:
        text=scene["narration"]
        units=list(text) if book["language"]=="zh-CN" else text.split()
        separator="" if book["language"]=="zh-CN" else " "
        groups=[]
        line=""
        for unit in units:
            joined=(line+separator+unit).strip()
            if line and font(36).getlength(joined)>1090:
                groups.append(line)
                line=unit
            else: line=joined
        groups.append(line)
        caption=groups[min(len(groups)-1,int(u*len(groups)))]
        size=36
        while font(size).getlength(caption)>1170:size-=1
        width=font(size).getlength(caption)/2
        d.rounded_rectangle((615-width,604,665+width,670),20,(4,12,31,158))
        d.text((640,634),caption,font=font(size),fill="white",anchor="mm")
    return im


def render(book,out):
    validate(book)
    with tempfile.TemporaryDirectory() as tmp:
        lengths=soundtrack(book,Path(tmp),FPS)
        cmd=["ffmpeg","-loglevel","error","-y","-f","rawvideo","-pix_fmt","rgb24","-s","1280x720",
             "-r",str(FPS),"-i","pipe:0","-i",str(Path(tmp)/"sound.wav"),"-c:v","libx264","-threads","4",
             "-preset","veryfast","-crf","19","-pix_fmt","yuv420p","-c:a","aac","-b:a","128k","-movflags","+faststart",str(out)]
        n=0
        x,stride,motion,gaze,zoom,waves,fly=246,0,0,0,1,0,0
        previous=None
        with subprocess.Popen(cmd,stdin=subprocess.PIPE) as proc:
            try:
                for i,(s,length) in enumerate(zip(book["scenes"],lengths)):
                    action=s["action"]
                    start=x
                    finish=min(580,x+(174 if action=="run" else 98)) if action in ("run","walk","jump") else x
                    cross=previous if i and any(s[k]!=book["scenes"][i-1][k] for k in ("place","light")) else None
                    for j in range(length):
                        u=j/length
                        x=start+(finish-start)*ease(u)
                        motion+=.17*((1 if action in ("walk","run") else 0)-motion)
                        stride+=motion*(.53 if action=="run" else .29)
                        gaze+=.09*((-15 if s["focus"]=="reflection" else 3 if s["focus"]=="firefly" else 16)-gaze)
                        zoom+=.042*((1.24 if s["focus"]=="firefly" else 1.11 if action=="look" else 1)-zoom)
                        target=1 if action in ("jump","run") else (.68 if waves>.2 and action=="look" else 0)
                        waves+=.035*(target-waves)
                        fly+=.062*((1 if s["focus"]=="firefly" else 0)-fly)
                        frame=render_frame(s,book,n/FPS,u,stride,motion,x,gaze,zoom,waves,fly if fly>.02 else 0)
                        if cross is not None and j<10:frame=Image.blend(cross,frame,ease(j/10))
                        if n<12 or n>=sum(lengths)-18:
                            frame=Image.blend(Image.new("RGB",(W,H),"#0b1427"),frame,min(1,n/12,(sum(lengths)-1-n)/18))
                        proc.stdin.write(frame.tobytes())
                        n+=1
                        previous=frame
            finally:
                proc.stdin.close()
            if proc.wait(): raise RuntimeError("Video encoding failed")


if __name__=="__main__":
    render(json.loads(Path(sys.argv[1]).read_text(encoding="utf8")),sys.argv[2])

"""Transport-only contracts for the shared 1280 x 720 presentation scene."""
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Palette(BaseModel):
    model_config = ConfigDict(extra="forbid")
    background: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")
    foreground: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")
    muted: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")
    accent: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")
    surface: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")


class Element(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    type: Literal["text", "shape", "image", "svg"]
    x: float = Field(ge=-2560, le=2560)
    y: float = Field(ge=-1440, le=1440)
    width: float = Field(ge=1, le=2560)
    height: float = Field(ge=1, le=1440)
    text: str = Field(default="", max_length=4000)
    fontSize: float = Field(default=28, ge=8, le=160)
    fontFamily: Literal["Noto Sans CJK SC", "Noto Serif CJK SC", "Noto Sans Mono CJK SC"] = "Noto Sans CJK SC"
    color: str | None = Field(default=None, pattern=r"^#[a-fA-F0-9]{6}$")
    bold: bool = False
    align: Literal["left", "center", "right"] = "left"
    fill: str | None = Field(default=None, pattern=r"^#[a-fA-F0-9]{6}$")
    gradient: list[str] | None = None
    gradientAngle: float = Field(default=90, ge=0, le=360)
    shadow: bool = False
    stroke: str | None = Field(default=None, pattern=r"^#[a-fA-F0-9]{6}$")
    strokeWidth: float = Field(default=1, ge=0, le=30)
    shape: Literal["rect", "ellipse", "line"] = "rect"
    radius: float = Field(default=0, ge=0, le=360)
    opacity: float = Field(default=1, ge=0, le=1)
    attachmentId: int | None = Field(default=None, ge=1, le=9007199254740991)
    assetId: int | None = Field(default=None, ge=1, le=9007199254740991)
    svg: str = Field(default="", max_length=32000)
    alt: str = Field(default="", max_length=300)
    fit: Literal["cover", "contain"] = "cover"

    @model_validator(mode="after")
    def technical_contract(self):
        if self.x >= 1280 or self.y >= 720 or self.x + self.width <= 0 or self.y + self.height <= 0:
            raise ValueError("Element outside canvas")
        if self.type == "text" and not self.text.strip():
            raise ValueError("Text element is empty")
        if self.type == "image" and (self.assetId is None) == (self.attachmentId is None):
            raise ValueError("Image requires exactly one owned reference")
        if self.type == "svg" and not self.svg.strip():
            raise ValueError("SVG element is empty")
        if self.gradient is not None:
            if len(self.gradient) != 2 or any(not re.fullmatch(r"#[a-fA-F0-9]{6}", color) for color in self.gradient):
                raise ValueError("Gradient needs exactly two hex colors")
        return self


class Asset(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(pattern=r"^(media|attachment):[1-9][0-9]{0,15}$")
    contentType: Literal["image/png", "image/jpeg", "image/webp", "image/gif"]
    data: str = Field(max_length=12 * 1024 * 1024)

import React from 'react';
import { QRCodeSVG } from 'qrcode.react';

export interface QrCodeSvgProps {
  value: string;
  size?: number;
  className?: string;
}

export const QrCodeSvg: React.FC<QrCodeSvgProps> = ({
  value,
  size = 220,
  className,
}) => {
  return (
    <div
      className={className}
      style={{
        display: 'inline-block',
        backgroundColor: '#FFFFFF',
        padding: '12px',
        borderRadius: '12px',
        lineHeight: 0,
      }}
    >
      <QRCodeSVG
        value={value}
        size={size}
        level="M"
        marginSize={4}
        bgColor="#FFFFFF"
        fgColor="#000000"
        title="Verification QR Code"
        style={{
          display: 'block',
          width: '100%',
          maxWidth: `${size}px`,
          height: 'auto',
          shapeRendering: 'crispEdges',
        }}
      />
    </div>
  );
};

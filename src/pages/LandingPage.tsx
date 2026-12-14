import React, { useEffect } from "react";

export default function LandingPage() {
  useEffect(() => {
    // Recarrega na raiz para que o servidor/Worker entregue a nova home estática (public/home.html)
    window.location.replace("/" + window.location.search);
  }, []);

  return (
    <div
      style={{
        backgroundColor: "#0f2a1c",
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: "#f2b705",
        fontFamily: "Montserrat, system-ui, sans-serif",
      }}
    >
      <p>Carregando Banana PRO...</p>
    </div>
  );
}

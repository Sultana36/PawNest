import { useContext, useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../api";
import { AuthContext } from "./Provider/AuthProvider";

// Asks the server for the logged-in user's role
const useRole = () => {
  const { user } = useContext(AuthContext);
  const [result, setResult] = useState({ email: null, role: null });

  useEffect(() => {
    if (!user?.email) return;
    axios.get(`${API_URL}/users/me`)
      .then((res) => setResult({ email: user.email, role: res.data.role }))
      .catch(() => setResult({ email: user.email, role: "user" }));
  }, [user?.email]);

  const ready = result.email === user?.email;
  return { role: ready ? result.role : null, loading: !ready };
};

export default useRole;